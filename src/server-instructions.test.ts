import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { serverInstructions, toolNamesFor } from "./server.js";

const configDir = mkdtempSync(join(tmpdir(), "devspace-server-instructions-config-"));
const agentDir = mkdtempSync(join(tmpdir(), "devspace-server-instructions-agent-"));
const env = {
  DEVSPACE_CONFIG_DIR: configDir,
  DEVSPACE_AGENT_DIR: agentDir,
  DEVSPACE_ALLOWED_ROOTS: process.cwd(),
  DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
  PORT: "1",
};

const withoutGlobalAgents = serverInstructions(loadConfig(env), toolNamesFor(loadConfig(env)));
assert.match(withoutGlobalAgents, /Use DevSpace as a local coding workspace/);
assert.doesNotMatch(withoutGlobalAgents, /Global Operator Instructions/);

writeFileSync(join(agentDir, "AGENTS.md"), "Always prefer focused verification.\n");
const config = loadConfig(env);
const instructions = serverInstructions(config, toolNamesFor(config));

assert.match(instructions, /Use DevSpace as a local coding workspace/);
assert.match(instructions, /DevSpace tool protocol controls how tools must be used/);
assert.match(instructions, /# Global Operator Instructions/);
assert.match(instructions, /Always prefer focused verification\./);
assert.ok(
  instructions.indexOf("Use DevSpace as a local coding workspace") <
    instructions.indexOf("# Global Operator Instructions"),
);
