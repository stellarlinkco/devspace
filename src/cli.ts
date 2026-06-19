#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as prompts from "@clack/prompts";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { satisfies } from "semver";
import { currentAllowedRoots, loadConfig, type ServerConfig } from "./config.js";
import {
  generateOwnerToken,
  loadDevspaceFiles,
  writeDevspaceAuth,
  writeDevspaceConfig,
  type DevspaceUserConfig,
} from "./user-config.js";

const DAEMON_DIR = join(homedir(), ".devspace");
const DAEMON_PID_FILE = join(DAEMON_DIR, "devspace.pid");
const DAEMON_LOG_FILE = join(DAEMON_DIR, "devspace.log");
const DAEMON_READY_TIMEOUT_MS = 10_000;
const DAEMON_READY_POLL_MS = 100;
import { expandHomePath } from "./roots.js";
import { TunnelManager } from "./tunnel.js";

type Command = "serve" | "stop" | "init" | "doctor" | "config" | "help";
const require = createRequire(import.meta.url);
const SUPPORTED_NODE_RANGE = ">=20.12 <27";
async function main(argv: string[]): Promise<void> {
  assertSupportedNode();

  const [rawCommand, ...args] = argv;

  // --daemon-child is internal: redirect stdio and run as daemon child
  if (rawCommand === "--daemon-child") {
    await runAsDaemonChild(args);
    return;
  }

  const command = normalizeCommand(rawCommand);

  switch (command) {
    case "serve": {
      const daemon = args.includes("--daemon") || args.includes("-d");
      await ensureConfigured();
      if (daemon) {
        await daemonize();
      } else {
        await serve();
      }
      return;
    }
    case "stop":
      await stopDaemon();
      return;
    case "init":
      await runInit({ force: args.includes("--force") });
      return;
    case "doctor":
      await runDoctor();
      return;
    case "config":
      runConfigCommand(args);
      return;
    case "help":
      printHelp();
      return;
  }
}

function normalizeCommand(command: string | undefined): Command {
  if (!command || command === "serve" || command === "start") return "serve";
  if (command === "stop" || command === "init" || command === "doctor" || command === "config") return command;
  if (command === "help" || command === "--help" || command === "-h") return "help";
  throw new Error(`Unknown command: ${command}`);
}

// ── Daemon management ─────────────────────────────────────────────────────

function readPid(): number | null {
  try {
    const raw = readFileSync(DAEMON_PID_FILE, "utf-8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isDevspaceDaemonProcess(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;

  const command = processCommandLine(pid);
  return Boolean(command?.includes("--daemon-child") && command.includes("devspace"));
}

function processCommandLine(pid: number): string | undefined {
  try {
    if (process.platform === "win32") {
      return execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: "utf8" },
      );
    }

    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
  } catch {
    return undefined;
  }
}

function localHealthUrl(config: Pick<ServerConfig, "host" | "port">): string {
  const host = config.host === "0.0.0.0"
    ? "127.0.0.1"
    : config.host === "::"
      ? "[::1]"
      : config.host.includes(":") && !config.host.startsWith("[")
        ? `[${config.host}]`
        : config.host;
  return `http://${host}:${config.port}/healthz`;
}

async function waitForDaemonReady(pid: number, healthUrl: string): Promise<void> {
  const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
  let lastError: string | undefined;

  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      throw new Error("daemon process exited before becoming ready");
    }

    try {
      const response = await fetch(healthUrl);
      if (response.ok) return;
      lastError = `health check returned HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    await new Promise((resolve) => setTimeout(resolve, DAEMON_READY_POLL_MS));
  }

  throw new Error(`daemon did not become ready within ${DAEMON_READY_TIMEOUT_MS}ms${lastError ? ` (${lastError})` : ""}`);
}

async function daemonize(): Promise<void> {
  mkdirSync(DAEMON_DIR, { recursive: true });
  const existingPid = readPid();
  if (existingPid && isDevspaceDaemonProcess(existingPid)) {
    console.log(`devspace is already running (PID ${existingPid})`);
    console.log(`Use 'devspace stop' to stop it first.`);
    process.exit(1);
  }

  const config = loadConfig();
  const healthUrl = localHealthUrl(config);

  // Resolve the current script path
  const entrypoint = process.argv[1];
  const childArgs = ["--daemon-child", ...process.argv.slice(2).filter(a => a !== "--daemon" && a !== "-d")];
  const child = spawn(process.execPath, [entrypoint, ...childArgs], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env },
  });

  child.unref();

  if (!child.pid) {
    throw new Error("Failed to start devspace daemon: child PID is unavailable.");
  }

  try {
    await waitForDaemonReady(child.pid, healthUrl);
  } catch (error) {
    if (isProcessAlive(child.pid)) {
      child.kill("SIGTERM");
    }
    throw new Error(
      `Failed to start devspace daemon: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  writeFileSync(DAEMON_PID_FILE, String(child.pid), { mode: 0o600 });
  console.log(`devspace daemon started (PID ${child.pid})`);
  console.log(`Logs: ${DAEMON_LOG_FILE}`);
}

async function stopDaemon(): Promise<void> {
  const pid = readPid();
  if (!pid) {
    console.log("devspace is not running (no PID file)");
    return;
  }

  if (!isProcessAlive(pid)) {
    console.log(`devspace PID ${pid} is not alive — removing stale PID file`);
    unlinkSync(DAEMON_PID_FILE);
    return;
  }
  if (!isDevspaceDaemonProcess(pid)) {
    console.log(`PID ${pid} is not a devspace daemon — removing stale PID file`);
    unlinkSync(DAEMON_PID_FILE);
    return;
  }

  process.kill(pid, "SIGTERM");
  console.log(`Sent SIGTERM to PID ${pid} — waiting for shutdown...`);

  // Wait up to 5s for graceful shutdown
  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 100));
    if (!isProcessAlive(pid)) {
      console.log("devspace stopped");
      try { unlinkSync(DAEMON_PID_FILE); } catch { /* ok */ }
      return;
    }
  }

  // Force kill
  console.log("Graceful shutdown timed out — force killing");
  try { process.kill(pid, "SIGKILL"); } catch { /* ok */ }
  try { unlinkSync(DAEMON_PID_FILE); } catch { /* ok */ }
  console.log("devspace stopped (forced)");
}

async function runAsDaemonChild(args: string[]): Promise<void> {
  // Reopen stdout/stderr to log file
  const { createWriteStream } = await import("node:fs");
  mkdirSync(DAEMON_DIR, { recursive: true });

  const logStream = createWriteStream(DAEMON_LOG_FILE, { flags: "a" });
  process.stdout.write = logStream.write.bind(logStream) as typeof process.stdout.write;
  process.stderr.write = logStream.write.bind(logStream) as typeof process.stderr.write;

  // Run the actual serve command
  const [rawCommand, ...rest] = args;
  const command = normalizeCommand(rawCommand);
  if (command === "serve") {
    await ensureConfigured();
    await serve();
  } else if (command === "stop") {
    await stopDaemon();
  }
}


async function ensureConfigured(): Promise<void> {
  const files = loadDevspaceFiles();
  if (files.configExists && files.authExists) return;
  if (process.env.DEVSPACE_OAUTH_OWNER_TOKEN) return;

  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      [
        "DevSpace is not configured and this terminal is non-interactive.",
        "",
        "Run:",
        "  devspace init",
        "",
        "Or provide DEVSPACE_OAUTH_OWNER_TOKEN and DEVSPACE_ALLOWED_ROOTS.",
      ].join("\n"),
    );
  }

  await runInit({ force: false });
}

async function runInit({ force }: { force: boolean }): Promise<void> {
  const files = loadDevspaceFiles();
  if (!force && files.configExists && files.authExists) {
    prompts.log.info(`DevSpace is already configured at ${files.dir}`);
    prompts.log.info("Run `devspace init --force` to update it.");
    return;
  }

  try {
    prompts.intro("DevSpace setup");

    const defaultRoots = files.config.allowedRoots?.join(", ") || process.cwd();
    const rootsAnswer = await textPrompt({
      message: `Where are your projects located? Press Enter to use ${defaultRoots}`,
      placeholder: defaultRoots,
      defaultValue: defaultRoots,
      validate: (value) => value?.trim() ? undefined : "Enter at least one project root.",
    });
    const allowedRoots = rootsAnswer
      .split(",")
      .map((root) => resolve(expandHomePath(root.trim())))
      .filter(Boolean);

    const defaultPort = String(files.config.port ?? 7676);
    const portAnswer = await textPrompt({
      message: `Which local port should DevSpace use? Press Enter to use ${defaultPort}`,
      placeholder: defaultPort,
      defaultValue: defaultPort,
      validate: validatePort,
    });
    const port = Number(portAnswer);

    prompts.note(
      [
        "DevSpace needs a public base URL so ChatGPT or Claude can reach this MCP server.",
        "Create a tunnel or reverse proxy with Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or your own HTTPS proxy.",
        "Paste the public origin here, without /mcp.",
        "",
        "Example: https://your-tunnel-host.example.com",
      ].join("\n"),
      "Public URL required",
    );
    let publicBaseUrl = normalizePublicBaseUrl(await textPrompt({
      message: files.config.publicBaseUrl
        ? `What is the public base URL? Press Enter to keep ${files.config.publicBaseUrl}`
        : "What is the public base URL?",
      placeholder: files.config.publicBaseUrl ?? "https://your-tunnel-host.example.com",
      defaultValue: files.config.publicBaseUrl ?? "",
      validate: validateRequiredPublicBaseUrl,
    }));

    // ── FRP Tunnel ───────────────────────────────────────────────────────
    const existingTunnel = files.config.tunnel;
    const existingFrp = existingTunnel?.frp;
    let tunnelConfig: DevspaceUserConfig["tunnel"] | undefined;

    const enableTunnel = await prompts.confirm({
      message: "Enable FRP tunnel for intranet penetration?",
      initialValue: existingTunnel?.enabled ?? false,
    });

    if (enableTunnel === true) {
      const frpServerAddr = await textPrompt({
        message: "FRP server address:",
        placeholder: existingFrp?.serverAddr ?? "129.204.158.228",
        defaultValue: existingFrp?.serverAddr ?? "129.204.158.228",
      });
      const frpServerPort = await textPrompt({
        message: "FRP server port:",
        placeholder: String(existingFrp?.serverPort ?? 7000),
        defaultValue: String(existingFrp?.serverPort ?? 7000),
        validate: validatePort,
      });
      const frpToken = await textPrompt({
        message: "FRP auth token:",
        placeholder: existingFrp?.token ? "****" : "",
        defaultValue: existingFrp?.token ?? "",
      });
      const frpTls = await prompts.confirm({
        message: "Enable TLS for FRP connection?",
        initialValue: existingFrp?.tls ?? true,
      });
      const frpRemotePort = await textPrompt({
        message: "Remote port on FRP server:",
        placeholder: String(existingFrp?.remotePort ?? 18777),
        defaultValue: String(existingFrp?.remotePort ?? 18777),
        validate: validatePort,
      });
      prompts.note(
        "Caddy on the remote server will route this domain to the FRP port.\nExample: devspace.stellarlink.co",
        "Tunnel domain",
      );
      const domain = await textPrompt({
        message: "Domain name for this tunnel:",
        placeholder: "devspace.stellarlink.co",
        defaultValue: "",
      });

      tunnelConfig = {
        enabled: true,
        type: "frp",
        frp: {
          serverAddr: frpServerAddr,
          serverPort: Number(frpServerPort),
          token: frpToken || undefined,
          tls: frpTls !== false,
          remotePort: Number(frpRemotePort),
        },
      };

      // Derive publicBaseUrl from domain if one was provided
      if (domain && domain.trim()) {
        const derivedUrl = `https://${domain.trim()}`;
        const defaultLocal = `http://127.0.0.1:${port}`;
        if (!publicBaseUrl || publicBaseUrl === defaultLocal) {
          publicBaseUrl = derivedUrl;
        }
      }
    }

    const config: DevspaceUserConfig = {
      host: files.config.host ?? "127.0.0.1",
      port,
      allowedRoots,
      publicBaseUrl,
      ...(tunnelConfig ? { tunnel: tunnelConfig } : {}),
    };
    const auth = {
      ownerToken: files.auth.ownerToken ?? generateOwnerToken(),
    };

    const configPath = writeDevspaceConfig(config);
    const authPath = writeDevspaceAuth(auth);

    const lines = [
      `Config: ${configPath}`,
      `Auth: ${authPath}`,
      `Local MCP URL: http://${config.host}:${config.port}/mcp`,
      ...(publicBaseUrl ? [`Public MCP URL: ${publicBaseUrl}/mcp`] : []),
    ];
    prompts.note(lines.join("\n"), "DevSpace configured");
    prompts.note(
      [
        `Owner password: ${auth.ownerToken}`,
        "Use this when ChatGPT or Claude asks you to approve DevSpace access.",
        `Stored at: ${authPath}`,
      ].join("\n"),
      "Owner password",
    );
    prompts.outro("Run `devspace serve` to start the MCP server.");
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      prompts.cancel("Setup cancelled");
      return;
    }
    throw error;
  }
}

async function serve(): Promise<void> {
  const sqliteStatus = checkSqliteNative();
  if (sqliteStatus !== "ok") {
    throw new Error(
      [
        "better-sqlite3 could not load for this Node runtime.",
        sqliteStatus,
        "",
        "Try reinstalling or rebuilding dependencies under the active Node version:",
        "  npm rebuild better-sqlite3",
      ].join("\n"),
    );
  }
  const { createServer } = await import("./server.js");
  const config = loadConfig();

  // ── Tunnel ──────────────────────────────────────────────────────────────
  let tunnel: TunnelManager | null = null;
  if (config.tunnel.enabled) {
    tunnel = new TunnelManager(config.tunnel, config.logging);
    const status = await tunnel.start();
    if (status.active) {
      console.log(`frpc tunnel established → ${config.publicBaseUrl}`);
    } else {
      console.warn("frpc tunnel could not be started — continuing without tunnel");
    }
  }

  const { app } = createServer(config);
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(`devspace listening on http://${config.host}:${config.port}/mcp`);
    console.log(`public base url: ${config.publicBaseUrl}`);
    console.log(`allowed roots: ${currentAllowedRoots(config).join(", ")}`);
    console.log(`allowed hosts: ${config.allowedHosts.join(", ")}`);
    if (config.allowedHosts.includes("*")) {
      console.warn("warning: Host header allowlist is disabled because DEVSPACE_ALLOWED_HOSTS=*");
    }
    console.log("auth: Owner password approval required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
  });

  const shutdown = () => {
    const cleanup = async () => {
      if (tunnel) await tunnel.stop();
      // Force exit after 3s if httpServer.close() callback doesn't fire
      const forceExit = setTimeout(() => process.exit(0), 3000);
      httpServer.close(() => {
        clearTimeout(forceExit);
        process.exit(0);
      });
    };
    cleanup();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function runDoctor(): Promise<void> {
  const files = loadDevspaceFiles();
  console.log(`Config dir: ${files.dir}`);
  console.log(`Config file: ${files.configExists ? files.configPath : "missing"}`);
  console.log(`Auth file: ${files.authExists ? files.authPath : "missing"}`);
  console.log(`Node: ${process.version} (${nodeVersionStatus()})`);
  console.log(`Node ABI: ${process.versions.modules}`);
  console.log(`Platform: ${process.platform} ${process.arch}`);
  console.log(`Git: ${checkGitAvailable()}`);
  console.log(`Bash shell: ${checkBashShell()}`);
  console.log(`SQLite native dependency: ${checkSqliteNative()}`);

  try {
    const config = loadConfig();
    console.log(`Local MCP URL: http://${config.host}:${config.port}/mcp`);
    console.log(`Public MCP URL: ${new URL("/mcp", config.publicBaseUrl).toString()}`);
    console.log(`Allowed roots: ${currentAllowedRoots(config).join(", ")}`);
    console.log(`Allowed hosts: ${config.allowedHosts.join(", ")}`);
  } catch (error) {
    console.log(`Config status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function runConfigCommand(args: string[]): void {
  const [subcommand, key, ...rest] = args;
  const files = loadDevspaceFiles();

  if (!subcommand || subcommand === "get") {
    console.log(JSON.stringify(files.config, null, 2));
    return;
  }

  if (subcommand === "add-root") {
    updateAllowedRoots(files.config, [key ?? "", ...rest], { append: true });
    console.log(`Updated ${files.configPath}`);
    return;
  }

  if (subcommand !== "set") {
    throw new Error(`Unknown config command: ${subcommand}`);
  }

  const value = rest.join(" ").trim();
  if (key === "publicBaseUrl") {
    if (!value) {
      throw new Error("Missing publicBaseUrl value.");
    }

    writeDevspaceConfig({
      ...files.config,
      publicBaseUrl: normalizeOptionalPublicBaseUrl(value),
    });
    console.log(`Updated ${files.configPath}`);
    return;
  }

  if (key === "allowedRoots") {
    updateAllowedRoots(files.config, splitRootValues(value), { append: false });
    console.log(`Updated ${files.configPath}`);
    return;
  }

  throw new Error("Supported config writes: `devspace config set publicBaseUrl <url|null>`, `devspace config set allowedRoots <root[,root...]>`, `devspace config add-root <root...>`.");
}

function splitRootValues(value: string): string[] {
  return value.split(",");
}

function updateAllowedRoots(
  config: DevspaceUserConfig,
  rawRoots: string[],
  options: { append: boolean },
): void {
  const roots = rawRoots
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(expandHomePath(entry)));

  if (roots.length === 0) {
    throw new Error("Enter at least one allowed root.");
  }

  const existingRoots = options.append
    ? (config.allowedRoots ?? []).map((entry) => resolve(expandHomePath(entry)))
    : [];
  const allowedRoots = Array.from(new Set([...existingRoots, ...roots]));

  writeDevspaceConfig({
    ...config,
    allowedRoots,
  });
}

function printHelp(): void {
  console.log(
    [
      "DevSpace",
      "",
      "Usage:",
      "  devspace                 Run first-time setup if needed, then start the server",
      "  devspace serve           Start the server",
      "  devspace init            Create or update ~/.devspace/config.json and auth.json",
      "  devspace doctor          Show config, runtime, and native dependency status",
      "  devspace config get      Print persisted config",
      "  devspace config set publicBaseUrl <url|null>",
      "  devspace config set allowedRoots <root[,root...]>",
      "  devspace config add-root <root...>",
      "",
      "For temporary tunnels:",
      "  DEVSPACE_PUBLIC_BASE_URL=https://example.trycloudflare.com devspace serve",
    ].join("\n"),
  );
}

function normalizeOptionalPublicBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "none") return null;

  return normalizePublicBaseUrl(trimmed);
}

function normalizePublicBaseUrl(value: string): string {
  const trimmed = value.trim();
  const parsed = new URL(trimmed);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

type TextPromptOptions = Omit<Parameters<typeof prompts.text>[0], "validate"> & {
  defaultValue: string;
  validate?: (value: string | undefined) => string | Error | undefined;
};

async function textPrompt(options: TextPromptOptions): Promise<string> {
  const result = await prompts.text({
    ...options,
    validate: (value) => options.validate?.(value?.trim() ? value : options.defaultValue),
  });
  if (prompts.isCancel(result)) throw new SetupCancelledError();
  const value = String(result).trim();
  return value || options.defaultValue;
}

function validatePort(value: string | undefined): string | undefined {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? undefined
    : "Enter a port between 1 and 65535.";
}

function validateRequiredPublicBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return "Enter the public URL from your tunnel or reverse proxy.";
  if (trimmed.endsWith("/mcp")) return "Enter the base URL only, without /mcp.";
  return validatePublicBaseUrl(trimmed);
}

function validatePublicBaseUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? undefined
      : "Use an http or https URL.";
  } catch {
    return "Enter a valid URL, for example https://your-tunnel-host.example.com.";
  }
}

function assertSupportedNode(): void {
  if (satisfies(process.versions.node, SUPPORTED_NODE_RANGE)) return;

  throw new Error(
    [
      `DevSpace requires Node ${SUPPORTED_NODE_RANGE}.`,
      `Current Node: ${process.version}`,
      "",
      "Install Node 22 LTS or use a version manager such as nvm, fnm, or mise.",
    ].join("\n"),
  );
}

function nodeVersionStatus(): string {
  return satisfies(process.versions.node, SUPPORTED_NODE_RANGE)
    ? `supported ${SUPPORTED_NODE_RANGE}`
    : `unsupported, requires ${SUPPORTED_NODE_RANGE}`;
}

class SetupCancelledError extends Error {}

function checkSqliteNative(): string {
  try {
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(":memory:");
    db.close();
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function checkGitAvailable(): string {
  try {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    return execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable (${message})`;
  }
}

function checkBashShell(): string {
  try {
    const { shell, args } = getShellConfig();
    return `${shell} ${args.join(" ")}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable (${message})`;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
