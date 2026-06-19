import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { homedir } from "node:os";
import type { LoggingConfig } from "./logger.js";
import { logEvent } from "./logger.js";

// ── Types ───────────────────────────────────────────────────────────────────

export interface FrpTunnelConfig {
  serverAddr: string;
  serverPort: number;
  token?: string;
  tls: boolean;
  remotePort: number;
  localPort: number;
  localIp: string;
}

export type TunnelType = "frp";

export interface TunnelSettings {
  enabled: boolean;
  type: TunnelType;
  frp: FrpTunnelConfig;
  frpcPath?: string;
  configDir?: string;
}

export interface TunnelStatus {
  active: boolean;
  type: TunnelType | null;
  pid: number | null;
  remoteAddr: string | null;
}

// ── Constants ───────────────────────────────────────────────────────────────

const FRPC_CONFIG_DIR = join(homedir(), ".devspace", "frpc");
const SHUTDOWN_TIMEOUT_MS = 5000;
const RESTART_RESET_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function isWindowsCommandScript(filePath: string): boolean {
  const extension = extname(filePath).toLowerCase();
  return process.platform === "win32" && (extension === ".cmd" || extension === ".bat");
}

function frpcBinaryNames(): string[] {
  return process.platform === "win32" ? ["frpc.exe", "frpc"] : ["frpc"];
}

// ── TunnelManager ───────────────────────────────────────────────────────────

export class TunnelManager {
  #child: ChildProcess | null = null;
  #crashCount = 0;
  #stableTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  #stopped = false;
  #configDir: string;

  constructor(
    private readonly settings: TunnelSettings,
    private readonly logging: LoggingConfig,
  ) {
    this.#configDir = settings.configDir ?? FRPC_CONFIG_DIR;
  }

  // ── Public API ──────────────────────────────────────────────────────────

  async start(): Promise<TunnelStatus> {
    const frpcPath = this.#resolveFrpcPath();
    if (!frpcPath) {
      logEvent(this.logging, "error", "tunnel_frpc_missing", {
        message: "frpc binary not found. Run: bash scripts/install-frpc.sh",
      });
      return { active: false, type: this.settings.type, pid: null, remoteAddr: null };
    }

    let status: TunnelStatus;
    try {
      const configPath = this.#writeConfig();
      logEvent(this.logging, "info", "tunnel_config_written", { configPath });

      await this.#spawnAndWait(frpcPath, configPath);
      status = this.status();
    } catch (error) {
      logEvent(this.logging, "error", "tunnel_start_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      await this.stop();
      return { active: false, type: this.settings.type, pid: null, remoteAddr: null };
    }
    if (status.active) {
      logEvent(this.logging, "info", "tunnel_started", {
        pid: status.pid,
        remotePort: this.settings.frp.remotePort,
      });
    }
    return status;
  }

  async stop(): Promise<void> {
    this.#stopped = true;

    clearTimeout(this.#stableTimer);
    this.#stableTimer = undefined;

    const child = this.#child;
    if (!child || child.exitCode !== null) return;
    if (child.pid === undefined) {
      this.#child = null;
      return;
    }

    const { promise, resolve } = createDeferred<void>();
    const killTimer = setTimeout(() => {
      logEvent(this.logging, "warn", "tunnel_force_kill", {
        pid: child.pid,
        reason: "SIGTERM timeout",
      });
      child.kill("SIGKILL");
      resolve();
    }, SHUTDOWN_TIMEOUT_MS);

    child.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });

    child.kill("SIGTERM");
    await promise;

    logEvent(this.logging, "info", "tunnel_stopped", { pid: child.pid });
  }

  status(): TunnelStatus {
    const child = this.#child;
    const active = child !== null && child.exitCode === null && child.pid !== undefined;
    return {
      active,
      type: active ? this.settings.type : null,
      pid: active ? child!.pid! : null,
      remoteAddr: active
        ? `${this.settings.frp.serverAddr}:${this.settings.frp.remotePort}`
        : null,
    };
  }

  // ── Private: frpc binary resolution ─────────────────────────────────────

  #resolveFrpcPath(): string | null {
    // 1. Explicit path
    if (this.settings.frpcPath && existsSync(this.settings.frpcPath)) {
      return this.settings.frpcPath;
    }

    // 2. PATH lookup
    const pathDirs = (process.env.PATH ?? "").split(delimiter);
    for (const dir of pathDirs) {
      for (const binaryName of frpcBinaryNames()) {
        const candidate = join(dir, binaryName);
        if (existsSync(candidate)) return candidate;
      }
    }

    // 3. Default install location
    for (const binaryName of frpcBinaryNames()) {
      const defaultPath = join(FRPC_CONFIG_DIR, binaryName);
      if (existsSync(defaultPath)) return defaultPath;
    }

    return null;
  }

  // ── Private: config generation ──────────────────────────────────────────

  #writeConfig(): string {
    mkdirSync(this.#configDir, { recursive: true });

    const { serverAddr, serverPort, token, tls, remotePort, localPort, localIp } =
      this.settings.frp;

    // Build TOML manually to avoid an extra dependency for 10 lines.
    const lines: string[] = [
      `serverAddr = ${tomlString(serverAddr)}`,
      `serverPort = ${serverPort}`,
    ];

    if (token) {
      lines.push("auth.method = \"token\"");
      lines.push(`auth.token = ${tomlString(token)}`);
    }

    if (tls) {
      lines.push("transport.tls.enable = true");
    }

    lines.push("");
    lines.push("[[proxies]]");
    lines.push(`name = "devspace-${process.pid}"`);
    lines.push('type = "tcp"');
    lines.push(`localIP = ${tomlString(localIp)}`);
    lines.push(`localPort = ${localPort}`);
    lines.push(`remotePort = ${remotePort}`);

    const configPath = join(this.#configDir, "frpc.toml");
    writeFileSync(configPath, lines.join("\n") + "\n", { mode: 0o600 });
    return configPath;
  }

  // ── Private: process lifecycle ──────────────────────────────────────────

  #spawnAndWait(frpcPath: string, configPath: string): Promise<void> {
    const { promise, resolve, reject } = createDeferred<void>();

    const child = spawn(frpcPath, ["-c", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: isWindowsCommandScript(frpcPath),
    });

    this.#child = child;

    child.stdout?.on("data", (data: Buffer) => {
      logEvent(this.logging, "debug", "tunnel_frpc_stdout", {
        message: data.toString().trim(),
      });
    });

    child.stderr?.on("data", (data: Buffer) => {
      logEvent(this.logging, "warn", "tunnel_frpc_stderr", {
        message: data.toString().trim(),
      });
    });

    child.on("error", (err) => {
      logEvent(this.logging, "error", "tunnel_frpc_spawn_error", {
        message: err.message,
      });
      if (!this.#stopped) reject(err);
    });

    child.once("exit", (code, signal) => {
      logEvent(this.logging, code === 0 ? "debug" : "warn", "tunnel_frpc_exit", {
        pid: child.pid,
        code,
        signal,
        crashCount: this.#crashCount,
      });

      if (this.#stopped) return;

      this.#crashCount++;
      this.#scheduleRestart(frpcPath, configPath);
    });

    // Wait briefly to let frpc start, then check if it's still alive.
    // frpc exits quickly on config errors (bad token, port conflict, etc.).
    setTimeout(() => {
      if (child.exitCode !== null) {
        reject(new Error(`frpc exited immediately with code ${child.exitCode}`));
        return;
      }
      this.#resetCrashCountAfterStable();
      resolve();
    }, 2000);
    return promise;
  }

  #scheduleRestart(frpcPath: string, configPath: string): void {
    const backoffMs = Math.min(1000 * Math.pow(2, this.#crashCount - 1), MAX_BACKOFF_MS);
    logEvent(this.logging, "info", "tunnel_restart_scheduled", {
      backoffMs,
      crashCount: this.#crashCount,
    });

    setTimeout(() => {
      if (this.#stopped) return;
      logEvent(this.logging, "info", "tunnel_restarting", {
        crashCount: this.#crashCount,
      });
      this.#spawnAndWait(frpcPath, configPath).catch(() => {
        // Errors are already logged in #spawnAndWait; restart loop continues via exit handler.
      });
    }, backoffMs);
  }

  // Knot: crashCount reset requires 30s stable runtime via setTimeout polling.
  // If frpc restarts faster than stable window we don't reset — conservative.
  #resetCrashCountAfterStable(): void {
    clearTimeout(this.#stableTimer);
    this.#stableTimer = setTimeout(() => {
      this.#crashCount = 0;
      this.#stableTimer = undefined;
    }, RESTART_RESET_MS);
  }
}
