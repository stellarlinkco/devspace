# DevSpace 内网穿透 & 二进制构建 — Execution Spec

## Goal

为 DevSpace 添加 FRP 隧道客户端集成、自定义域名支持、二进制构建能力，白名单热加载验证。

## Scope

### In scope

- `src/tunnel.ts` — TunnelManager 类（frpc 子进程管理）
- `scripts/install-frpc.sh` — 自动下载 frpc 安装脚本
- `src/config.ts` — TunnelSettings 接口 + 环境变量解析
- `src/user-config.ts` — 隧道配置持久化到 config.json
- `src/cli.ts` — `serve()` 隧道启停 / `init()` 交互式配置
- `scripts/build-binary.sh` — bun compile 构建脚本
- `package.json` — build:binary 命令
- `docs/remote-setup.md` — 远程服务器配置指引
- 现有白名单热加载行为验证

### Out of scope

- frps 服务端代码
- Cloudflare Tunnel 集成
- better-sqlite3 替换
- Web UI 变更
- 新增 npm 依赖

## Relevant Context

| 事实 | 来源 |
|------|------|
| 远程 frps 地址 129.204.158.228:7000，TLS 强制 | `ssh root@129.204.158.228` |
| token: `33cf144e1b5851ee019fe8ac1392e80c5055cb59ddf9f85c` | `/etc/frp/geo.token` |
| 可用远程端口：18788、18880、9922 | `frps-geo.toml` allowPorts |
| Caddy 已路由 `geo.stellarlink.co` → :18080 | `/etc/caddy/Caddyfile` |
| 白名单热加载：`currentAllowedRoots()` 每次读文件 | `src/config.ts:247-262` |
| Deferred promise helper must support Node ≥20.12 | `src/tunnel.ts:createDeferred()` |
| Node ≥20.12，ESM，TypeScript 6.x | `package.json` |

## Terms / Assumptions

- **frpc**: FRP 客户端二进制，由 fatedier/frp 项目提供
- **TunnelManager**: 管理单个 frpc 子进程生命周期的类
- **退避重启**: 崩溃后等待 `min(2^n, 60)` 秒后重试，n 为连续失败次数
- **假设**: 远程 Caddy 和 DNS 由运维手动配置一次，devspace 不通过 SSH 操作远程
- **假设**: frpc 从 GitHub Releases 下载，安装到 `~/.devspace/frpc/`
- **假设**: bun build --compile 在 CI/开发机上有 bun ≥1.2 可用

## Affected Surfaces

- **Code**: `src/tunnel.ts` (新), `src/config.ts`, `src/user-config.ts`, `src/cli.ts`
- **Data / schema**: `~/.devspace/config.json` 新增 `tunnel` 字段, `~/.devspace/frpc/frpc.toml`
- **API / CLI**: `devspace serve`（启动/停止隧道）, `devspace init`（交互式配置）, `devspace config tunnel`（查看/修改隧道配置）
- **Tests**: `src/config.test.ts` 新增隧道配置解析测试
- **Docs / ops**: `docs/remote-setup.md` (新), `docs/tunnel-and-binary-prd.md` (已有)

## Technical Direction

### Phase 1: 隧道模块 (`src/tunnel.ts`)

```typescript
export class TunnelManager {
  private process: ChildProcess | null = null;
  private crashCount = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly settings: TunnelSettings,
    private readonly logging: LoggingConfig,
  ) {}

  async start(): Promise<TunnelStatus> {
    // 1. resolveFrpcPath() — 查找 frpc 二进制
    // 2. 生成 frpc.toml 到 ~/.devspace/frpc/frpc.toml
    // 3. spawn("frpc", ["-c", configPath])
    // 4. 监听 stdout/stderr → logEvent
    // 5. 监听 exit → 退避重启 (除非 this.stopped)
    // 6. 等待 2s 确认进程存活
  }

  async stop(): Promise<void> {
    this.stopped = true;
    // SIGTERM → 等待 5s → SIGKILL
  }

  status(): TunnelStatus { ... }

  private resolveFrpcPath(): string { ... }
  private generateFrpcToml(): string { ... }
  private scheduleRestart(): void { ... }
}
```

**关键模式**:
- 使用本地 `createDeferred()` 等待进程就绪，避免在 Node 20.12 支持范围内依赖较新的 `Promise.withResolvers()`
- 使用 `logEvent(config.logging, ...)` 输出日志
- frpc 的 stderr 以 `warn` 级别记录，stdout 以 `debug` 级别
- 指数退避重置在成功运行 30s 后

### Phase 2: 配置扩展

**`src/config.ts`** 新增接口和解析函数:

```typescript
export interface FrpTunnelConfig {
  serverAddr: string;
  serverPort: number;
  token?: string;
  tls: boolean;
  remotePort: number;
  localPort: number;
  localIp: string;
}

export interface TunnelSettings {
  enabled: boolean;
  type: "frp";
  frp: FrpTunnelConfig;
  frpcPath?: string;
}

// 在 ServerConfig 中新增字段
export interface ServerConfig {
  // ...existing
  tunnel: TunnelSettings;
}
```

解析函数遵循现有模式（`parseBoolean`, `parsePort` 等）:
- `parseTunnelConfig(env, files): TunnelSettings`
- 环境变量 `DEVSPACE_TUNNEL_ENABLED` → `tunnel.enabled`
- 环境变量 `DEVSPACE_TUNNEL_FRP_*` → `tunnel.frp.*`
- `loadConfig()` 中调用 `parseTunnelConfig()`

**`src/user-config.ts`** 扩展:

```typescript
export interface DevspaceUserConfig {
  // ...existing
  tunnel?: {
    enabled?: boolean;
    type?: "frp";
    frp?: {
      serverAddr?: string;
      serverPort?: number;
      token?: string;
      tls?: boolean;
      remotePort?: number;
    };
  };
}
```

### Phase 3: CLI 集成

**`serve()` 改造**:

```
serve():
  sqliteStatus = checkSqliteNative()     // 现有
  config = loadConfig()                   // 现有
  // 新增 ↓
  tunnel: TunnelManager | null = null
  if config.tunnel.enabled:
    tunnel = new TunnelManager(config.tunnel, config.logging)
    tunnelStatus = await tunnel.start()
    console.log(`frpc tunnel → ${config.publicBaseUrl}`)
  // 现有 ↓
  { app } = createServer(config)
  httpServer = app.listen(...)
  // 新增 shutdown ↓
  shutdown = async () => {
    tunnel?.stop()
    httpServer.close(() => process.exit(0))
  }
```

**`init()` 新增交互**（在 `publicBaseUrl` 步骤之后）:

```
? Enable FRP tunnel for stable intranet penetration? (yes/no)
  → Yes:
    ? FRP server address: [129.204.158.228]
    ? FRP server port: [7000]
    ? FRP auth token: [****]
    ? Enable TLS: [yes]
    ? Remote port on FRP server: [18788]
    ? Domain name (e.g., devspace.stellarlink.co): [_______]
```

收集到的配置写入 `DevspaceUserConfig.tunnel`，通过 `writeDevspaceConfig()` 持久化。

### Phase 4: 远程服务器配置

`docs/remote-setup.md` 包含：

1. DNS: `devspace.stellarlink.co` A → `129.204.158.228`
2. Caddy: 追加域名路由配置
3. 验证: `curl https://devspace.stellarlink.co/healthz`

**不需要修改 remote-setup.md 的 PRD 先，等 Phase 3 完成后再生成。**

### Phase 5: 二进制构建

`scripts/build-binary.sh`:

```bash
#!/bin/bash
set -euo pipefail

# 1. Build TypeScript + UI
npm run build

# 2. Compile to binary
bun build dist/cli.js \
  --compile \
  --outfile dist/devspace \
  --target bun-linux-x64

# 3. Multi-platform (可选)
# bun build dist/cli.js --compile --outfile dist/devspace-darwin-arm64 --target bun-darwin-arm64
```

`package.json` 新增:
```json
"build:binary": "bash scripts/build-binary.sh"
```

## Validation Plan

- **VAL-001**: `devspace serve` 启动后 frpc 子进程存在
  - Surface: CLI
  - Evidence: `ps aux | grep frpc` 输出包含 frpc 进程

- **VAL-002**: `Ctrl+C` 后 frpc 进程在 6s 内退出
  - Surface: CLI
  - Evidence: `timeout 10 devspace serve` + `ps aux | grep frpc` 无结果

- **VAL-003**: kill frpc 后自动重启
  - Surface: CLI
  - Evidence: `kill <frpc-pid>` 后 5s 内新 frpc 进程出现

- **VAL-004**: 连续崩溃指数退避
  - Surface: CLI
  - Evidence: 日志显示重启间隔 1s → 2s → 4s

- **VAL-005**: `devspace init` 交互式隧道配置
  - Surface: CLI
  - Evidence: 走完 init 流程后 `cat ~/.devspace/config.json` 包含 tunnel 字段

- **VAL-006**: `bun run build:binary` 产出可执行文件
  - Surface: CLI
  - Evidence: `file dist/devspace` 显示 ELF/Mach-O 二进制

- **VAL-007**: 白名单热加载
  - Surface: API
  - Evidence: 修改 config.json allowedRoots → `open_workspace` 调用返回新路径

- **VAL-008**: 域名访问 healthz
  - Surface: HTTP
  - Evidence: `curl https://devspace.stellarlink.co/healthz` → `{"ok":true,"name":"devspace"}`

## Risks / Open Questions

| 风险 | 缓解 |
|------|------|
| bun compile 不支持 better-sqlite3 native addon | 二进制分发时要求目标机器有 Node 环境或预装 better-sqlite3；文档标注此限制 |
| frpc 二进制平台兼容性 | install-frpc.sh 自动检测 `uname -sm` 下载对应版本 |
| 远程 Caddy 配置错误导致服务中断 | Caddy 支持 `caddy validate` 预检查；配置前备份 |
| frpc token 泄露 | config.json 权限 0o600，token 不输出到日志 |

## Mission Handoff

- **Suggested milestones**: 按 Phase 1→6 顺序推进，每阶段独立验证
- **Required evidence**: 每个 VAL 需要对应的 CLI 输出 / 进程状态 / HTTP 响应
- **Human gates**:
  - Phase 4 远程服务器配置需人工执行 Caddy reload
  - Phase 5 二进制构建需在目标平台验证
  - Phase 6 端到端验证需 DNS 生效（最长 48h 传播）

Readiness: Ready
Reason: 所有阻塞问题已在前序对话中解决（frpc 分发方式、远程配置策略、init 交互范围）；验证路径明确。
Next: 开始 Phase 1 实施 — 创建 `src/tunnel.ts`。
