# ChatGPT-Native `.agents` Instructions and Skills PRD

## Problem Statement

DevSpace should let ChatGPT act as the coding agent using the user's ChatGPT session/token while DevSpace provides safe local MCP tools. The current desired direction is not to run a second local model agent. DevSpace needs stronger default instructions and skill discovery so ChatGPT reliably follows operator/project rules before using local file, edit, search, and shell tools.

## Goals

- Make DevSpace a ChatGPT-native local coding harness, not a second model agent.
- Keep the existing Pi-backed local tool bridge for file/search/edit/shell behavior.
- Default global agent resources to `~/.agents`.
- Include the DevSpace tool protocol first in MCP server instructions, then append `~/.agents/AGENTS.md` as global operator guidance.
- Load workspace project instructions from `<workspace>/.agents/AGENTS.md` and `<workspace>/AGENTS.md` when `open_workspace` runs.
- Discover skills from workspace and global `.agents/skills` directories and return concise skill metadata to ChatGPT.
- Preserve DevSpace backend safety boundaries: OAuth, allowed roots, workspace IDs, path checks, shell cwd checks.

## Non-goals

- Do not embed OMP SDK `createAgentSession` or run a local second agent loop.
- Do not consume OpenAI/Anthropic/API tokens outside the user's ChatGPT session.
- Do not add OMP RPC, OMP SDK, `agent_prompt`, `agent_state`, or `agent_abort` tools.
- Do not add LSP, DAP, browser, Git first-class tools, hashline edits, hooks, or memory in this slice.
- Do not broaden filesystem access beyond configured allowed roots and advertised skill/instruction files.

## Users / Actors

- Operator: runs DevSpace locally or behind a tunnel and configures allowed roots.
- ChatGPT MCP host: connects to DevSpace, receives server instructions and tool schemas, then calls tools.
- ChatGPT model: uses the returned instructions, workspace metadata, and skill metadata to decide which DevSpace tools to call.

## User Stories

1. As an operator, I want DevSpace to append my `~/.agents/AGENTS.md` guidance to its MCP instructions so ChatGPT gets my global coding rules whenever it connects.
2. As an operator, I want workspace `.agents/AGENTS.md` loaded on `open_workspace` so project rules are fresh and project-specific.
3. As an operator, I want DevSpace to expose available skills with descriptions and paths so ChatGPT can read a matching skill before acting.
4. As an operator, I want DevSpace to keep using ChatGPT as the only reasoning/model loop so coding work consumes ChatGPT tokens, not another provider.

## Functional Requirements

- FR-001: DevSpace MUST keep a built-in tool protocol at the start of `serverInstructions`.
- FR-002: DevSpace MUST append readable `~/.agents/AGENTS.md` content after the built-in tool protocol with clear source boundaries.
- FR-003: If `~/.agents/AGENTS.md` is missing or unreadable, DevSpace MUST still start and return built-in instructions.
- FR-004: DevSpace MUST default `agentDir` to `~/.agents` while preserving `DEVSPACE_AGENT_DIR` override and `~` expansion.
- FR-005: `open_workspace` MUST return loaded instruction files from `<workspace>/.agents/AGENTS.md` and `<workspace>/AGENTS.md`, with de-duplication.
- FR-006: Skill discovery MUST include, in priority order: `<workspace>/.agents/skills`, `<workspace>/.pi/skills`, `~/.agents/skills`, and `DEVSPACE_SKILL_PATHS`.
- FR-007: Skill metadata returned by `open_workspace` MUST include `name`, `description`, `path`, and `source`.
- FR-008: Same-name skills MUST prefer the earlier priority source and report a diagnostic for ignored collisions.
- FR-009: `serverInstructions` MUST tell ChatGPT to read a matching skill path before acting.
- FR-010: DevSpace MUST NOT expose embedded model-agent tools or depend on OMP SDK for this slice.

## Acceptance Criteria

- AC-001: Starting DevSpace with no `~/.agents/AGENTS.md` succeeds and includes built-in tool protocol.
- AC-002: Starting DevSpace with a temporary `DEVSPACE_AGENT_DIR` containing `AGENTS.md` includes that file content in server instructions after a clear header.
- AC-003: `open_workspace` over a workspace containing `.agents/AGENTS.md` returns that file in `agentsFiles`.
- AC-004: `open_workspace` over a workspace containing `.agents/skills/<name>/SKILL.md` returns that skill in `skills`.
- AC-005: Tests and typecheck pass on the Pi-backed architecture.
- AC-006: `package.json` depends on `@earendil-works/pi-coding-agent` and does not depend on `@oh-my-pi/pi-coding-agent` for this slice.
- AC-007: No `agent_prompt`, `agent_state`, or `agent_abort` MCP tools are registered.

## Edge Cases / Failure Handling

- Missing global `AGENTS.md`: omit the appended section without warning-level startup failure.
- Unreadable global `AGENTS.md`: omit content and keep startup healthy.
- Duplicate instruction paths: return each path once.
- Skill without description: include diagnostic; do not crash.
- Duplicate skill name: keep first by priority, emit collision diagnostic.
- Workspace path outside allowed roots: keep existing rejection behavior.

## Constraints

- DevSpace tool protocol has priority over appended global/project instructions.
- Appended instructions are MCP server/workspace instructions, not ChatGPT global system prompt.
- Security must be enforced in backend code, not by prompt alone.
- Keep this slice small; advanced OMP-like tools come later.

## Out of Scope

- Runtime migration to Bun.
- Native OMP agent loop.
- OMP RPC.
- New model provider configuration.
- New high-level coding-agent tool.

---

# Execution Spec

## Goal

Implement ChatGPT-native `.agents` instructions and skills on the existing DevSpace MCP/Pi tool bridge.

## Scope

### In scope

- Restore original Pi dependency/tool bridge if the worktree contains experimental OMP/Bun changes.
- Default `agentDir` to `~/.agents`.
- Append global `AGENTS.md` to MCP server instructions after the built-in DevSpace tool protocol.
- Load workspace `.agents/AGENTS.md` during `open_workspace`.
- Load skills from `.agents/skills` and `.pi/skills` in deterministic priority order.
- Update docs and examples for ChatGPT-only token behavior.

### Out of scope

- Embedded OMP SDK session.
- Bun-only runtime.
- LSP/DAP/Git/hashline tools.

## Relevant Context

- Current desired architecture: ChatGPT is the only model/agent loop; DevSpace is the local hand over MCP.
- Prior discussion rejected embedded OMP agent because it consumes a second model provider token.
- Pi-backed tools already provide file/search/edit/shell primitives with DevSpace allowed-root checks.

## Terms / Assumptions

- `serverInstructions`: MCP server-level instructions seen by the MCP host/model; useful but not a true ChatGPT global system prompt.
- `agentsFiles`: instruction file contents returned by `open_workspace`.
- `skills`: instruction packages described by metadata and read on demand through the `read` tool.
- Assumption: first implementation supports `AGENTS.md`; `SYSTEM.md`/`APPEND_SYSTEM.md` are deferred.

## Affected Surfaces

- Code:
  - `src/config.ts`
  - `src/server.ts`
  - `src/workspaces.ts`
  - `src/skills.ts`
  - `src/pi-tools.ts`
  - `src/cli.ts`
  - package/runtime files if experimental OMP/Bun changes exist
- Data / schema:
  - none expected
- API / CLI / UI:
  - MCP server instructions
  - `open_workspace` structured content
  - `read` access rules for advertised skills
- Tests:
  - config tests
  - skills tests
  - workspace tests
  - existing review checkpoint tests
- Docs / ops:
  - `.env.example`
  - `docs/configuration.md`
  - `docs/chatgpt-coding-workflow.md`

## Technical Direction

- Keep DevSpace built-in tool protocol concise and first.
- Append global instructions using a boundary like:
  - `# Global Operator Instructions`
  - source path
  - note that DevSpace tool security rules still win.
- Implement global AGENTS reading as best-effort file read based on `config.agentDir`.
- Keep workspace instruction loading local to `open_workspace`.
- Use deterministic skill priority and collision diagnostics.
- Keep Pi tool wrappers; do not call or import OMP SDK.

## Validation Plan

- VAL-001: Config defaults and overrides, Surface: CLI/config, Evidence: `npm test` config coverage.
- VAL-002: Global AGENTS appended to server instructions, Surface: MCP server construction or helper test, Evidence: focused test/assertion.
- VAL-003: Workspace `.agents/AGENTS.md` returned by `open_workspace` registry, Surface: workspace manager, Evidence: workspace test.
- VAL-004: Skills priority and collision diagnostics, Surface: skills loader, Evidence: skills test.
- VAL-005: No embedded OMP agent tools/dependency, Surface: package/server, Evidence: typecheck/build and code inspection.
- VAL-006: Runtime still starts, Surface: CLI/server, Evidence: `node dist/cli.js doctor` after build.

## Risks / Open Questions

- MCP hosts may cache server instructions; users may need to reconnect/re-scan after edits.
- Tool protocol prompt improves behavior but is not a security boundary.
- Old experimental Bun/OMP files in the worktree must be removed carefully without deleting unrelated user work.

## Mission Handoff

- Suggested milestones:
  1. Restore Pi/Node baseline and remove embedded OMP artifacts.
  2. Implement global AGENTS append and workspace `.agents` loading.
  3. Implement deterministic skill loading and docs.
  4. Run tests/typecheck/build/doctor.
- Required evidence:
  - exact test/build commands and pass output.
  - confirmation package dependency is Pi-backed.
- Human gates:
  - None; requirements are now explicit.

Readiness: Ready
Reason: Goal, non-goals, affected files, priority rules, and validation seams are defined.
Next: Implement the PRD in the local DevSpace clone.
