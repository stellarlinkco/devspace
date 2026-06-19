import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig } from "./logger.js";
import { TunnelManager, type TunnelSettings } from "./tunnel.js";

const logging: LoggingConfig = {
  level: "silent",
  format: "json",
  requests: false,
  assets: false,
  toolCalls: false,
  shellCommands: false,
  trustProxy: false,
};

const root = await mkdtemp(join(tmpdir(), "devspace-tunnel-test-"));
const binDir = join(root, "bin");
const configDir = join(root, "runtime-config");
await mkdir(binDir, { recursive: true });

const isWindows = platform() === "win32";
const frpcPath = join(binDir, isWindows ? "frpc.cmd" : "frpc");
if (isWindows) {
  await writeFile(frpcPath, '@echo off\r\nnode -e "setTimeout(() => {}, 30_000)"\r\n');
} else {
  await writeFile(frpcPath, "#!/usr/bin/env node\nsetTimeout(() => {}, 30_000);\n");
  await chmod(frpcPath, 0o700);
}

const settings: TunnelSettings = {
  enabled: true,
  type: "frp",
  frpcPath,
  configDir,
  frp: {
    serverAddr: "frp.example.com\"quoted",
    serverPort: 7000,
    tls: true,
    remotePort: 18777,
    localPort: 7676,
    localIp: "127.0.0.1",
  },
};

const manager = new TunnelManager(settings, logging);
const status = await manager.start();
try {
  assert.equal(status.active, true);

  const configText = await readFile(join(configDir, "frpc.toml"), "utf8");
  assert.match(configText, /serverAddr = "frp\.example\.com\\"quoted"/);
  await assert.rejects(readFile(join(binDir, "frpc.toml"), "utf8"), /ENOENT/);
} finally {
  await manager.stop();
}
