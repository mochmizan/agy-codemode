# Changelog

All notable changes to `agy-codemode` are documented in this file.

## [0.3.0] - 2026-12-01

### Added
- **Antigravity Customizations & Marketplace Auto-Discovery (`src/discovery.mjs`):** Read-only scanner for `~/.gemini/config/plugins/` (`plugin.json` JSONC + `mcp_config.json`) and `~/.gemini/config/config.json` with `${PLUGIN_ROOT}`, `${PLUGIN_DATA}`, `${userHome}`, and `${env:VAR:-default}` expansion.
- **Zero-Spawn Schema Fast-Path:** Reads Antigravity's `~/.gemini/antigravity/mcp/` cache for IDE-enabled plugins during sync without spawning duplicate stdio servers.
- **Plugin Classification & Safety Guards:** Canonical `realpathSync` self-recursion check, meta-plugin denylist, OAuth `401` detection (`oauth-keep-native`), and MCP App UI detection (`_meta.ui.resourceUri` → `mcp-app-ui`).
- **Auto-Managed Server Roster:** Idempotent `<!-- CODEMODE_ROSTER:START/END -->` block in `plugin/rules/AGENTS.md` so offloaded/disabled MCP plugins remain discoverable at ~15 tokens/server.
- **Zero-dep BM25 Search & Incremental Sync:** Ranked tool search with `detail: "names" | "summary" | "full"`, `serverOverview`, `instructions`/`skills` metadata, per-server `configHash` caching, and mid-session delta resync.
- **CLI Additions:** `discover` (table + `--json`) and `keep-skills <plugin> | --prune` managing official `~/.gemini/config/skills.json`.
- **Lifecycle & Security Hardening:** `connectPromise` deduplication lock, 10-minute `.unref()`'d idle stdio reaper, dynamic configured-secret redaction, and tightened `node --permission` FS read allowlists.
- **Packaging & CI:** Portable `${PLUGIN_ROOT}` `mcp_config.json`, `package.json`, `install.sh`, `LICENSE`, `plugin/assets/logo.svg`, and GitHub Actions CI workflow.

## [0.2.2] - 2026-12-01

### Added
- Pre-imported built-in `native` globals (`readFile`, `runCommand`, `manageTask`, `writeFile`, `editFile`) in `codemode_execute` scripts.
- Hybrid routing discipline in `plugin/rules/AGENTS.md` (Code Mode for multi-file reads/filtering/chains/MCPs; native parallel `edit_file`/`write_file` for user-facing edits).

## [0.1.0] - 2026-11-28

### Added
- Initial zero-dependency Antigravity plugin implementing Anthropic's Code Execution with MCP (`codemode_search`, `codemode_execute`, typed `.ts` tool stubs, Bubblewrap + Node `--permission` sandbox, per-run authenticated UDS bridge).
