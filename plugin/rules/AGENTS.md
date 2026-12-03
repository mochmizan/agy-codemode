# Code Mode (`agy-codemode_agy-codemode`)

**Hybrid routing:**
- Use `codemode_execute({ code, timeoutMs?, maxOutputChars? })` (MCP server `agy-codemode_agy-codemode`, no need to read its schema file) for reading/auditing 3+ files, grepping/parsing/filtering large outputs in JS/TS, dependent multi-step chains/loops, patterned edits across 3+ files, edits + inline `runCommand` verify in 1 turn, test batches, and upstream MCP calls. Batch with `Promise.all`, filter inside the script, and `console.log` only the compact summary.
- Use Antigravity's **native `run_command`** for standalone shell, `git`, or Python CLI scripts — do **not** wrap a single `runCommand("python3 ...")` or `git` command inside `codemode_execute` unless filtering/chaining multiple tool/MCP calls in JS (wrapping adds JS/Python quoting bugs and output tokens with zero turn savings).
- Use Antigravity's **native `edit_file` / `write_file`** for 1–4 standalone user-facing edits (without inline verify) so native Undo (`Revert file changes`) and the diff UI track every change.
- **Hybrid MCP rule:** 1 quick call on an enabled native MCP → `call_mcp_tool` is fine; 2+ calls, loops, filtering, cross-MCP chains, or offloaded/disabled MCPs → `codemode_search` + `codemode_execute`.

**Pre-imported globals in `codemode_execute` (top-level `await` + TS, no `import` needed):**
- `readFile({ Path, StartLine?, EndLine?, ByteOffset? })` → returns `{ path, content, totalLines, startLine, endLine, truncated }`
- `runCommand({ CommandLine, Cwd?, WaitMsBeforeAsync?, IsDaemon? })`
- `manageTask({ Action: "list"|"status"|"send_input"|"kill", TaskId?, Input? })`
- `writeFile({ Path, Content, Overwrite?, Append? })` / `editFile({ Path, Target, Replacement })` *(patterned 3+ file loops, edit+verify batches, generated/scratch; prefer native for standalone user-facing edits)*

**Upstream MCP discovery:** Use `codemode_search({ query?, server?, detail?, resync?, workspace? })` for discovered Antigravity plugins, global MCPs in `~/.gemini/codemode/servers.json`, and per-project overrides in `<workspace>/.agents/codemode.json` (imported via `./servers/<server>/<tool>.ts`).
- **Per-project scoping (`<workspace>/.agents/codemode.json`):** `{ "enable": ["..."], "disable": ["..."], "mcpServers": { ... } }` (mark global servers `"optIn": true` and/or use `${WORKSPACE}` in `~/.gemini/codemode/servers.json`; repo-defined `mcpServers` require adding the workspace to `trustedWorkspaces`).
