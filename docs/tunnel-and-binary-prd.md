# DevSpace 内网穿透 & 二进制构建 — PRD

## Problem Statement

DevSpace 当前仅支持通过 Cloudflare Tunnel 等外部工具暴露公网地址，用户需手动配置隧道并在 `DEVSPACE_PUBLIC_BASE_URL` 中声明。团队已有一台专用内网穿透服务器（129.204.158.228，运行 frps + Caddy），但 DevSpace 缺少原生的 FRP 客户端集成和自定义域名配置能力。此外，项目仅以 Node.js 源码分发，无独立二进制，部署门槛高。

## Goals

1. DevSpace 内置 FRP 隧道客户端，启动时自动建立内网穿透，关闭时自动清理
2. 支持自定义域名（如 `devspace.stellarlink.co`），通过 `DEVSPACE_PUBLIC_BASE_URL` 联动隧道
3. 支持 `bun build --compile` 产出独立二进制，降低部署依赖
4. `devspace init` 交互式引导配置隧道参数，降低上手门槛
5. 白名单路径（`allowedRoots`）支持热加载（无需重启服务）

## Non-goals

- 不实现通用隧道抽象层（仅 FRP，Cloudflare Tunnel 仍由外部工具处理）
- 不实现 frps 服务端管理（远程 frps/Caddy 配置为一次性手动操作）
- 不替换 better-sqlite3 为 bun:sqlite（保持现有数据层不变）
- 不改动 MCP 协议、OAuth 流程、工作区管理的现有行为
- 不实现多隧道并发或负载均衡

## Users / Actors

| 角色 | 描述 |
|------|------|
| **DevSpace 运维者** | 配置隧道参数，管理远程服务器 Caddy/FRP/DNS |
| **终端用户（AI Agent）** | 通过 `https://devspace.stellarlink.co/mcp` 访问 MCP 服务，对隧道无感知 |

## User Stories

1. 作为 **DevSpace 运维者**，我运行 `devspace init` 时能交互式输入 FRP 服务器地址、token、域名，配置自动持久化到 `~/.devspace/config.json`。
2. 作为 **DevSpace 运维者**，我运行 `devspace serve` 后，frpc 隧道自动建立，终端输出 `frpc tunnel → https://devspace.stellarlink.co`。
3. 作为 **DevSpace 运维者**，我 `Ctrl+C` 停止服务后，frpc 子进程被自动终止，不留孤儿进程。
4. 作为 **DevSpace 运维者**，frpc 意外崩溃时能在 5 秒内自动重启，连续崩溃时使用指数退避。
5. 作为 **终端用户**，我通过 `https://devspace.stellarlink.co/healthz` 能获取 `{"ok":true,"name":"devspace"}`。
6. 作为 **DevSpace 运维者**，我修改 `~/.devspace/config.json` 的 `allowedRoots` 后，下一次 `open_workspace` 调用立即生效，无需重启。

## Functional Requirements

- **FR-001**: 系统 MUST 在 `serve` 启动时读取 `tunnel.enabled` 配置，若为 true 则启动 frpc 子进程
- **FR-002**: 系统 MUST 在 `serve` 关闭时（SIGINT/SIGTERM）先终止 frpc 子进程再关闭 HTTP 服务
- **FR-003**: 系统 MUST 在 frpc 异常退出时自动重启，连续失败使用指数退避（1s → 2s → 4s → … → max 60s）
- **FR-004**: 系统 MUST 自动生成合法的 `frpc.toml` 配置文件并写入 `~/.devspace/frpc/`
- **FR-005**: 系统 MUST 按以下优先级查找 frpc 二进制：`DEVSPACE_FRPC_PATH` → `PATH` 中的 `frpc` → `~/.devspace/frpc/frpc`
- **FR-006**: 系统 MUST 在 frpc 不可用时输出明确的安装指引（指向 `scripts/install-frpc.sh`）
- **FR-007**: `devspace init` MUST 在现有流程的 `publicBaseUrl` 步骤后，询问是否启用 FRP 隧道，并收集 serverAddr / serverPort / token / remotePort / domain
- **FR-008**: 隧道配置 MUST 可通过环境变量（`DEVSPACE_TUNNEL_*`）和 `config.json` 两种方式提供，环境变量优先级更高
- **FR-009**: `DEVSPACE_PUBLIC_BASE_URL` 在隧道启用时自动推导为 `https://<domain>`（若未显式设置）
- **FR-010**: 系统 MUST 提供 `bun run build:binary` 产出独立二进制文件 `dist/devspace`
- **FR-011**: `currentAllowedRoots()` MUST 每次调用时重新读取 `config.json`，支持热加载（已实现，需验证）

## Acceptance Criteria

- **AC-001**: 配置隧道参数后执行 `devspace serve`，`ps aux | grep frpc` 可见 frpc 子进程
- **AC-002**: `Ctrl+C` 停止 devspace 后，frpc 进程在 6 秒内退出
- **AC-003**: Kill frpc 进程后，devspace 在 5 秒内自动重启 frpc
- **AC-004**: 连续 kill frpc 3 次，重启间隔呈指数增长
- **AC-005**: `https://devspace.stellarlink.co/healthz` 返回 `{"ok":true,"name":"devspace"}`
- **AC-006**: 修改 `~/.devspace/config.json` 的 `allowedRoots` 后，新 `open_workspace` 调用使用更新后的路径列表
- **AC-007**: `devspace init` 完整走通 FRP 配置交互流程，生成的 `config.json` 包含正确的 `tunnel` 字段
- **AC-008**: `bun run build:binary` 成功产出 `dist/devspace` 二进制，`./dist/devspace serve` 正常启动

## Edge Cases / Failure Handling

| 场景 | 预期行为 |
|------|----------|
| frpc 二进制不存在 | 输出错误信息 + 安装指引，devspace HTTP 服务仍正常启动（无隧道） |
| frps 服务器不可达 | frpc 持续重试连接（frpc 自带重连），devspace HTTP 服务正常 |
| 远程端口被占用 | frpc 启动失败，输出 stderr，devspace 继续运行 |
| token 错误 | frpc 认证失败，输出 stderr |
| 磁盘空间不足无法写 frpc.toml | 输出错误，隧道不启动，HTTP 服务正常 |
| `publicBaseUrl` 与隧道域名不一致 | 以 `publicBaseUrl` 为准（用户显式声明优先） |
| frpc 僵尸进程 | SIGTERM 5s 超时后 SIGKILL 强制终止 |
| 多个 devspace 实例同时启动 | frpc 配置中 `name` 字段包含 PID 以避免冲突 |

## Constraints

- 远程服务器 frps v0.68.0，TLS 强制开启，token 文件认证
- 远程 Caddy 路由基于域名 → 127.0.0.1:port
- 可用远程端口：18788、18880、9922（推荐 18788 给 devspace）
- Node.js ≥20.12，TypeScript 6.x，ESM only
- Deferred promise handling must stay compatible with Node.js ≥20.12; do not depend on newer runtime-only APIs without raising `engines.node`.

## Out of Scope

- frps 服务端安装/配置（已就绪）
- Cloudflare Tunnel 自动管理
- 多级代理 / 跳板机穿透
- Web UI 管理隧道状态
- 隧道流量监控 / 限速
- 自动签发/续期 TLS 证书（由 Caddy 处理）
