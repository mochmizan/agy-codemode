# Code Mode (`agy-codemode_agy-codemode`)

**Routing:**
- Use `codemode_execute({ code, timeoutMs?, maxOutputChars? })` (MCP `agy-codemode_agy-codemode`, no schema read needed) to batch independent calls (`Promise.allSettled`), chain dependent steps, filter large outputs before logging a compact summary, or call offloaded/multi-step upstream MCPs.
- Use native `run_command` for standalone shell, `git`, or Python CLI commands (never wrap a single CLI call in JS).
- Use native `edit_file` / `write_file` for standalone user-facing edits (so Undo/diff UI tracks them); use `codemode_execute` only for patterned multi-file edits or edit+verify batches.
- **Keep stdout compact:** Filter, slice, or summarize inside JS before `console.log` (or raise `maxOutputChars` only when needed) — raw multi-file dumps truncate mid-output and force a second read.

**Globals in `codemode_execute` (top-level `await` + TS, no `import` needed):**
- `readFile({ Path, StartLine?, EndLine?, ByteOffset? })` → `{ path, content, totalLines, startLine, endLine, truncated }`
- `runCommand({ CommandLine, Cwd?, WaitMsBeforeAsync?, IsDaemon? })` → `{ status, exitCode, stdout, stderr, truncated, taskId }`
- `manageTask({ Action: "list"|"status"|"send_input"|"kill", TaskId?, Input? })`
- `writeFile({ Path, Content, Overwrite?, Append? })` / `editFile({ Path, Target, Replacement })`

**Upstream MCPs:** Call `codemode_search({ query?, server?, detail?, resync?, workspace? })` to discover offloaded/configured MCPs, then import from `./servers/<server>/<tool>.ts` inside `codemode_execute`.
