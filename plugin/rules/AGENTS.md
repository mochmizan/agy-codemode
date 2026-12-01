# Code Mode (`agy-codemode_agy-codemode`)

**Hybrid routing:**
- Use `codemode_execute({ code, timeoutMs?, maxOutputChars? })` (MCP server `agy-codemode_agy-codemode`, no need to read its schema file) for reading/auditing 3+ files, grepping/parsing/filtering large outputs, dependent multi-step chains/loops, test batches, and upstream MCP calls. Batch with `Promise.all`, filter inside the script, and `console.log` only the compact summary.
- Use Antigravity's **native parallel `edit_file` / `write_file`** for file edits so native Undo (`Revert file changes`) and the diff UI track every change.
- **Hybrid MCP rule:** 1 quick call on an enabled native MCP → `call_mcp_tool` is fine; 2+ calls, loops, filtering, cross-MCP chains, or offloaded/disabled MCPs → `codemode_search` + `codemode_execute`.

**Pre-imported globals in `codemode_execute` (top-level `await` + TS, no `import` needed):**
- `readFile({ Path, StartLine?, EndLine?, ByteOffset? })`
- `runCommand({ CommandLine, Cwd?, WaitMsBeforeAsync?, IsDaemon? })`
- `manageTask({ Action: "list"|"status"|"send_input"|"kill", TaskId?, Input? })`
- `writeFile({ Path, Content, Overwrite?, Append? })` / `editFile({ Path, Target, Replacement })` *(bulk/generated/scratch only; prefer native for user-facing edits)*

**Upstream MCP discovery:** Use `codemode_search({ query?, server?, detail?, resync?, workspace? })` for discovered Antigravity plugins, global MCPs in `~/.gemini/codemode/servers.json`, and per-project overrides in `<workspace>/.agents/codemode.json` (imported via `./servers/<server>/<tool>.ts`).
- **Per-project scoping (`<workspace>/.agents/codemode.json`):** `{ "enable": ["..."], "disable": ["..."], "mcpServers": { ... } }` (mark global servers `"optIn": true` and/or use `${WORKSPACE}` in `~/.gemini/codemode/servers.json`; repo-defined `mcpServers` require adding the workspace to `trustedWorkspaces`).
