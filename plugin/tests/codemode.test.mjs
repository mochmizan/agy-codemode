import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ensureLayout, loadServersConfig, readActiveSession } from "../src/config.mjs";
import { formatRosterText, searchCatalog, syncCatalog, synthesizeServerSummary, updateRosterFile } from "../src/codegen.mjs";
import { discoverAntigravityPlugins, keepPluginSkills } from "../src/discovery.mjs";
import { formatExecuteResult, formatSearchResult, spillOutputToFile, stripTerminalNoise } from "../src/format.mjs";
import { executeInSandbox, probeBwrap, redactSecretsText } from "../src/sandbox.mjs";
import { MAX_TASK_LOG_BYTES, NativeServerClient } from "../src/native-server.mjs";
import { UpstreamPool } from "../src/upstream-pool.mjs";
import { runSessionStart } from "../hooks/session-start.mjs";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, "mock-mcp-server.mjs");
const MCP_SERVER = path.resolve(__dirname, "..", "src", "mcp-server.mjs");

function makeTempHome({ includeNative = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-test-"));
  const p = ensureLayout(dir);
  fs.writeFileSync(
    p.serversJson,
    JSON.stringify(
      {
        builtins: { native: includeNative },
        mcpServers: {
          mock: {
            command: process.execPath,
            args: [MOCK_SERVER],
            env: {
              MOCK_UPSTREAM_SECRET: "super-secret-upstream-token-99999",
            },
          },
        },
      },
      null,
      2
    ) + "\n"
  );
  return dir;
}

test("1. Sync upstream MCP server & generate typed TypeScript stubs", async () => {
  const home = makeTempHome();
  const pool = new UpstreamPool(loadServersConfig(home));
  try {
    const meta = await syncCatalog(home, pool);
    assert.equal(meta.errors.length, 0);
    assert.equal(meta.toolCount, 3);
    assert.deepEqual(meta.servers, ["mock"]);

    const listStub = path.join(home, "servers", "mock", "listItems.ts");
    const getStub = path.join(home, "servers", "mock", "getItem.ts");
    assert.ok(fs.existsSync(listStub), "listItems.ts generated");
    assert.ok(fs.existsSync(getStub), "getItem.ts generated");

    const listSrc = fs.readFileSync(listStub, "utf8");
    assert.match(listSrc, /export interface ListItemsInput/);
    assert.match(listSrc, /priority\?: "P0" \| "P1" \| "P2"/);
    assert.match(listSrc, /export async function listItems/);

    // Progressive disclosure search levels
    const namesRes = searchCatalog(home, { query: "item", detail: "names" });
    assert.equal(namesRes.matchedCount, 2);
    assert.equal(namesRes.tools[0].source, undefined);

    const fullRes = searchCatalog(home, { query: "get", server: "mock", detail: "full" });
    assert.equal(fullRes.returnedCount, 1);
    assert.match(fullRes.tools[0].source, /export async function getItem/);
  } finally {
    await pool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("2. Programmatic batching (Promise.all + local filter + workspace persistence)", async () => {
  const home = makeTempHome();
  const pool = new UpstreamPool(loadServersConfig(home));
  try {
    await syncCatalog(home, pool);

    const res = await executeInSandbox({
      home,
      pool,
      code: `
        import fs from "node:fs";
        import { listItems } from "./servers/mock/listItems.ts";
        import { getItem } from "./servers/mock/getItem.ts";
        import { echoSecretCheck } from "./servers/mock/echoSecretCheck.ts";

        const p0 = (await listItems({ priority: "P0" })) as Array<{ id: number }>;
        const details = await Promise.all(p0.map((x) => getItem({ id: x.id })));
        const secretCheck = await echoSecretCheck();

        fs.writeFileSync("./workspace/p0-summary.json", JSON.stringify(details, null, 2));
        console.log(JSON.stringify({ count: details.length, titles: details.map((d: any) => d.title), secretCheck }));
      `,
    });

    assert.equal(res.ok, true, `Sandbox failed: ${res.stderr}`);
    assert.equal(res.mcpCalls.length, 4, "1 list + 2 get + 1 secretCheck");
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.count, 2);
    assert.deepEqual(parsed.titles, ["Fix login crash", "Memory leak in worker"]);
    assert.equal(parsed.secretCheck.hasSecret, true);

    // Persisted workspace artifact
    const saved = JSON.parse(fs.readFileSync(path.join(home, "workspace", "p0-summary.json"), "utf8"));
    assert.equal(saved.length, 2);
  } finally {
    await pool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("3. Saved skill execution (~/.gemini/codemode/skills/<name>.ts)", async () => {
  const home = makeTempHome();
  const pool = new UpstreamPool(loadServersConfig(home));
  try {
    await syncCatalog(home, pool);
    fs.writeFileSync(
      path.join(home, "skills", "count_p0.ts"),
      `import { listItems } from "./servers/mock/listItems.ts";
const items = (await listItems({ priority: "P0" })) as unknown[];
console.log("p0=" + items.length);
`
    );

    const res = await executeInSandbox({ home, pool, skill: "count_p0" });
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.stdout.trim(), "p0=2");
  } finally {
    await pool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("4. Sandbox security: host FS isolation, secret isolation, no child_process, timeout, redaction", async () => {
  const home = makeTempHome();
  const canaryFile = path.join(os.tmpdir(), `agy-cm-canary-${process.pid}.txt`);
  fs.writeFileSync(canaryFile, "TOP_SECRET_CANARY_VALUE");
  const pool = new UpstreamPool(loadServersConfig(home));

  try {
    await syncCatalog(home, pool);

    // 4a. Cannot read host canary file or upstream secret env
    const res1 = await executeInSandbox({
      home,
      pool,
      code: `
        import fs from "node:fs";
        let canReadCanary = false;
        try {
          fs.readFileSync(${JSON.stringify(canaryFile)}, "utf8");
          canReadCanary = true;
        } catch {}
        console.log(JSON.stringify({
          canReadCanary,
          upstreamSecretVisible: Boolean(process.env.MOCK_UPSTREAM_SECRET),
        }));
      `,
    });
    assert.equal(res1.ok, true, res1.stderr);
    const sec1 = JSON.parse(res1.stdout.trim());
    assert.equal(sec1.canReadCanary, false, "Host canary file must be unreadable");
    assert.equal(sec1.upstreamSecretVisible, false, "Upstream MCP secret env must not leak");

    // 4b. Cannot spawn child processes
    const res2 = await executeInSandbox({
      home,
      pool,
      code: `
        import cp from "node:child_process";
        cp.execSync("echo pwned");
      `,
    });
    assert.equal(res2.ok, false, "child_process must be denied");

    // 4c. Network blocked when bwrap is available
    const bwrap = probeBwrap();
    if (bwrap.available) {
      const resNet = await executeInSandbox({
        home,
        pool,
        code: `
          try {
            await fetch("https://1.1.1.1/", { signal: AbortSignal.timeout(1500) });
            console.log("NET_OPEN");
          } catch (e: any) {
            console.log("NET_BLOCKED");
          }
        `,
      });
      assert.equal(resNet.ok, true, resNet.stderr);
      assert.equal(resNet.sandboxMode, "bwrap+node-permission");
      assert.equal(resNet.stdout.trim(), "NET_BLOCKED");
    }

    // 4d. Timeout enforcement
    const resTimeout = await executeInSandbox({
      home,
      pool,
      timeoutMs: 1000,
      code: `while (true) {}`,
    });
    assert.equal(resTimeout.ok, false);
    assert.equal(resTimeout.timedOut, true);

    // 4e. Secret redaction
    const redacted = redactSecretsText("Authorization: Bearer abcdef1234567890abcdef and ghp_1234567890abcdefghijkl");
    assert.ok(!redacted.includes("abcdef1234567890abcdef"));
    assert.ok(!redacted.includes("ghp_1234567890abcdefghijkl"));
    assert.match(redacted, /\[REDACTED\]/);
  } finally {
    await pool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
    try { fs.unlinkSync(canaryFile); } catch {}
  }
});

test("5. Full MCP server stdio protocol (initialize -> tools/list -> tools/call)", async () => {
  const home = makeTempHome();
  const proc = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, AGY_CODEMODE_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  const waiters = new Map();
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout on ${method}`)), 15_000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };

  try {
    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0" },
    });
    assert.equal(init.result.serverInfo.name, "agy-codemode");

    const list = await rpc("tools/list", {});
    assert.equal(list.result.tools.length, 2);
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      ["codemode_search", "codemode_execute"]
    );

    const search = await rpc("tools/call", {
      name: "codemode_search",
      arguments: { query: "item", resync: true },
    });
    const searchText = search.result.content[0].text;
    assert.match(searchText, /^`\[codemode_search: 2\/2 matched/);
    assert.ok(searchText.includes("\n\n```text\n"));
    assert.ok(searchText.includes("mock/list_items"));

    const exec = await rpc("tools/call", {
      name: "codemode_execute",
      arguments: {
        code: `import { listItems } from "./servers/mock/listItems.ts"; const r = await listItems(); console.log(JSON.stringify({ total: (r as any[]).length }));`,
      },
    });
    assert.equal(exec.result.isError, false);
    const execText = exec.result.content[0].text;
    const execMatch = execText.match(/^`(\[ok exit=0 \d+ms .+ \| 1x mock\.list_items\])`\n\n```text\n([\s\S]*)\n```$/);
    assert.ok(execMatch, `Unexpected execute format:\n${execText}`);
    assert.equal(JSON.parse(execMatch[2].trim()).total, 4);
  } finally {
    proc.kill("SIGTERM");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("6. Built-in native server (readFile, writeFile, editFile, runCommand, manageTask)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-native-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-work-"));
  const targetFile = path.join(workDir, "nested", "sample.txt");
  const bgHelperPath = path.join(workDir, "bg-echo.mjs");
  fs.writeFileSync(
    bgHelperPath,
    [
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  const idx = buf.indexOf("\\n");',
      '  if (idx !== -1) {',
      '    console.log("GOT:" + buf.slice(0, idx).trim());',
      '    setTimeout(() => {}, 30000);',
      '  }',
      '});',
      "",
    ].join("\n"),
    "utf8"
  );
  ensureLayout(home);
  const pool = new UpstreamPool(loadServersConfig(home));

  try {
    const meta = await syncCatalog(home, pool);
    assert.equal(meta.errors.length, 0);
    assert.deepEqual(meta.servers, ["native"]);
    assert.equal(meta.toolCount, 5);

    for (const stub of ["readFile.ts", "writeFile.ts", "editFile.ts", "runCommand.ts", "manageTask.ts"]) {
      assert.ok(fs.existsSync(path.join(home, "servers", "native", stub)), `${stub} generated`);
    }

    const res = await executeInSandbox({
      home,
      pool,
      code: `
        import { writeFile } from "./servers/native/writeFile.ts";
        import { readFile } from "./servers/native/readFile.ts";
        import { editFile } from "./servers/native/editFile.ts";
        import { runCommand } from "./servers/native/runCommand.ts";
        import { manageTask } from "./servers/native/manageTask.ts";

        const filePath = ${JSON.stringify(targetFile)};
        await writeFile({ Path: filePath, Content: "alpha\\nbeta\\ngamma\\n" });
        await editFile({ Path: filePath, Target: "beta", Replacement: "BETA_EDITED" });
        const readRes = (await readFile({ Path: filePath, StartLine: 1, EndLine: 3 })) as any;

        const syncCmd = (await runCommand({ CommandLine: "echo hello-native", Cwd: ${JSON.stringify(workDir)} })) as any;

        // Background task: read one line from stdin, echo it, then wait until killed (cross-platform)
        const bgCmd = (await runCommand({
          CommandLine: ${JSON.stringify(`"${process.execPath}" "${bgHelperPath}"`)},
          IsDaemon: true,
        })) as any;

        await manageTask({ Action: "send_input", TaskId: bgCmd.taskId, Input: "ping123\\n" });
        await new Promise((r) => setTimeout(r, 400));
        const statusRes = (await manageTask({ Action: "status", TaskId: bgCmd.taskId })) as any;
        const listRes = (await manageTask({ Action: "list" })) as any;
        const killRes = (await manageTask({ Action: "kill", TaskId: bgCmd.taskId })) as any;

        console.log(JSON.stringify({
          content: readRes.content,
          syncOut: syncCmd.stdout.trim(),
          bgStatus: bgCmd.status,
          bgStdout: statusRes.stdout.trim(),
          taskCount: listRes.tasks.length,
          killed: killRes.killed,
        }));
      `,
    });

    assert.equal(res.ok, true, `Native sandbox failed: ${res.stderr}`);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.content, "alpha\nBETA_EDITED\ngamma");
    assert.equal(out.syncOut, "hello-native");
    assert.equal(out.bgStatus, "running");
    assert.equal(out.bgStdout, "GOT:ping123");
    assert.ok(out.taskCount >= 2);
    assert.equal(out.killed, true);
  } finally {
    await pool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("7. Compact plain-text formatting, ANSI stripping, head+tail truncation, and spill-to-file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-fmt-"));
  try {
    // ANSI + \r progress bar cleanup
    const noisy = "\x1b[32mPASS\x1b[0m\nloading 10%\rloading 50%\rloaded 100%\n";
    assert.equal(stripTerminalNoise(noisy), "PASS\nloaded 100%\n");

    // Normal stdout + stderr + aggregated call counts (including error count)
    const mixed = formatExecuteResult(
      {
        ok: false,
        exitCode: 1,
        timedOut: false,
        sandboxMode: "bwrap+node-permission",
        durationMs: 42,
        mcpCalls: [
          { server: "native", tool: "read_file", ok: true, durationMs: 2 },
          { server: "native", tool: "read_file", ok: true, durationMs: 1 },
          { server: "native", tool: "run_command", ok: false, durationMs: 30 },
        ],
        stdout: "\x1b[36mstep 1 ok\x1b[0m\n",
        stderr: "TypeError: boom\n",
        truncated: false,
      },
      { home }
    );
    assert.equal(
      mixed,
      "`[err exit=1 42ms bwrap+node-permission | 2x read_file, 1x run_command (1 err)]`\n\n```text\nstep 1 ok\n--- stderr ---\nTypeError: boom\n```"
    );

    // Markdown fence safety: triple backticks in body switch to ~~~; both ``` and ~~~ grow fence to ````
    const withTicks = formatExecuteResult(
      {
        ok: true,
        exitCode: 0,
        timedOut: false,
        sandboxMode: "bwrap+node-permission",
        durationMs: 7,
        mcpCalls: [],
        stdout: "```js\nconsole.log(1);\n```\n",
        stderr: "",
        truncated: false,
      },
      { home }
    );
    assert.ok(withTicks.includes("\n\n~~~text\n```js\nconsole.log(1);\n```\n~~~"), `Expected ~~~ fence:\n${withTicks}`);

    const withBoth = formatExecuteResult(
      {
        ok: true,
        exitCode: 0,
        timedOut: false,
        sandboxMode: "bwrap+node-permission",
        durationMs: 8,
        mcpCalls: [],
        stdout: "```\ncode\n```\n~~~\nmore\n~~~\n",
        stderr: "",
        truncated: false,
      },
      { home }
    );
    assert.ok(withBoth.includes("\n\n````text\n```\ncode\n```\n~~~\nmore\n~~~\n````"), `Expected 4-backtick fence:\n${withBoth}`);

    // Tail-biased head+tail truncation + spill-to-file
    const lines = Array.from({ length: 300 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}: payload-abcdefghij`);
    const bigStdout = lines.join("\n") + "\nFINAL_ERROR: AssertionError at line 300";
    const formatted = formatExecuteResult(
      {
        ok: false,
        exitCode: 1,
        timedOut: false,
        sandboxMode: "bwrap+node-permission",
        durationMs: 99,
        mcpCalls: [],
        stdout: bigStdout,
        stderr: "",
        truncated: false,
      },
      { home, maxOutputChars: 1_200 }
    );
    assert.ok(Buffer.byteLength(formatted, "utf8") <= 1_200, `Expected compact output <= 1200 bytes, got ${Buffer.byteLength(formatted, "utf8")}`);
    assert.ok(formatted.includes("line-001:"), "Head preserved");
    assert.ok(formatted.includes("FINAL_ERROR: AssertionError at line 300"), "Tail preserved");
    assert.match(formatted, /\.\.\. \[truncated: omitted \d+ lines \/ \d+ bytes — full output \(301 lines\): (.+\.log)\] \.\.\./);

    const spillMatch = formatted.match(/full output \(301 lines\): (.+\.log)\]/);
    assert.ok(spillMatch, "Spill file path present");
    const spillContent = fs.readFileSync(spillMatch[1], "utf8");
    assert.equal(spillContent, bigStdout);

    // Compact codemode_search formatting
    const searchOut = formatSearchResult(
      {
        configuredServers: ["native"],
        totalIndexedTools: 5,
        matchedCount: 1,
        returnedCount: 1,
        errors: [],
        tools: [
          {
            server: "native",
            tool: "read_file",
            fn: "readFile",
            signature: "readFile(args: { Path: string })",
            description: "Read a UTF-8 file",
            importPath: "./servers/native/readFile.ts",
          },
        ],
      },
      { detail: "summary" }
    );
    assert.ok(searchOut.startsWith("`[codemode_search: 1/1 matched (5 indexed) | servers: native]`\n\n```text\n"));
    assert.ok(searchOut.endsWith("\n```"));
    assert.ok(searchOut.includes("native/read_file (./servers/native/readFile.ts)"));
    assert.ok(searchOut.includes("sig: readFile(args: { Path: string })"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("8. Output stress test: UTF-8 byte ceiling, surrogate-pair safety, single-line & 100-tool search", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-stress-"));
  const hasLoneSurrogate = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next < 0xdc00 || next > 0xdfff) return true;
        i++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  try {
    // 1. 300KB flood even with caller asking for 50,000 -> hard-clamped <= 9,500 UTF-8 bytes
    const flood = Array.from({ length: 5000 }, (_, i) => `row-${i}: ${"z".repeat(50)}`).join("\n") + "\nEND_MARKER";
    const floodOut = formatExecuteResult(
      { ok: true, exitCode: 0, timedOut: false, sandboxMode: "bwrap+node-permission", durationMs: 12, mcpCalls: [], stdout: flood, stderr: "", truncated: true },
      { home, maxOutputChars: 50_000 }
    );
    assert.ok(Buffer.byteLength(floodOut, "utf8") <= 9_500, `Flood exceeded 9500B: ${Buffer.byteLength(floodOut, "utf8")}`);
    assert.ok(floodOut.includes("sandbox-cap"));
    assert.ok(floodOut.includes("END_MARKER"));

    // 2. Single-line 50KB minified JSON (no newlines)
    const singleLine = JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ id: i, v: "abcdef" })) });
    const singleOut = formatExecuteResult(
      { ok: true, exitCode: 0, timedOut: false, sandboxMode: "bwrap+node-permission", durationMs: 5, mcpCalls: [], stdout: singleLine, stderr: "", truncated: false },
      { home }
    );
    assert.ok(Buffer.byteLength(singleOut, "utf8") <= 6_000);
    assert.match(singleOut, /omitted \d+ bytes — full output \(1 line\):/);

    // 3. 4-byte emoji flood -> strictly <= 6,000 UTF-8 bytes AND zero broken surrogate pairs
    const emojiFlood = "🔥".repeat(10_000);
    const emojiOut = formatExecuteResult(
      { ok: true, exitCode: 0, timedOut: false, sandboxMode: "bwrap+node-permission", durationMs: 5, mcpCalls: [], stdout: emojiFlood, stderr: "", truncated: false },
      { home }
    );
    assert.ok(Buffer.byteLength(emojiOut, "utf8") <= 6_000, `Emoji exceeded 6000B: ${Buffer.byteLength(emojiOut, "utf8")}`);
    assert.equal(hasLoneSurrogate(emojiOut), false, "Must never split UTF-16 surrogate pairs");

    // 4. 100-tool codemode_search -> strictly <= 6,000 UTF-8 bytes
    const manyTools = Array.from({ length: 100 }, (_, i) => ({
      server: "big",
      tool: `tool_${i}`,
      fn: `tool${i}`,
      signature: `tool${i}(input: { a: string, b: number }): Promise<unknown>`,
      description: `Description for tool ${i} with some extra text to pad length`,
      importPath: `./servers/big/tool${i}.ts`,
    }));
    const searchOut = formatSearchResult({
      configuredServers: ["big"],
      totalIndexedTools: 100,
      matchedCount: 100,
      returnedCount: 100,
      errors: [],
      tools: manyTools,
    });
    assert.ok(Buffer.byteLength(searchOut, "utf8") <= 6_000, `Search exceeded 6000B: ${Buffer.byteLength(searchOut, "utf8")}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("9. Built-in native helpers are pre-imported as globals (and backward-compatible with explicit imports)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-globals-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-globals-work-"));
  const sampleFile = path.join(workDir, "hello.txt");
  fs.writeFileSync(sampleFile, "alpha\nbeta\n", "utf8");

  const pool = new UpstreamPool(loadServersConfig(home));
  try {
    await syncCatalog(home, pool);

    // 1. Zero-import global usage (default bwrap mode)
    const res1 = await executeInSandbox({
      home,
      pool,
      code: `
        const hasAll = [readFile, writeFile, editFile, runCommand, manageTask].every((f) => typeof f === "function");
        const r = await readFile({ Path: ${JSON.stringify(sampleFile)} });
        const cmd = await runCommand({ CommandLine: "echo preloaded-ok", WaitMsBeforeAsync: 2000 });
        console.log(JSON.stringify({ hasAll, content: r.content.trim(), echo: cmd.stdout.trim() }));
      `,
    });
    assert.equal(res1.ok, true, `Global preload failed: ${res1.stderr}`);
    const parsed1 = JSON.parse(res1.stdout.trim());
    assert.equal(parsed1.hasAll, true);
    assert.equal(parsed1.content, "alpha\nbeta");
    assert.equal(parsed1.echo, "preloaded-ok");

    // 2. Explicit import still works without duplicate-identifier SyntaxError (also exercises fallback mode)
    const res2 = await executeInSandbox({
      home,
      pool,
      forceNoBwrap: true,
      code: `
        import { readFile } from "./servers/native/readFile.ts";
        const r = await readFile({ Path: ${JSON.stringify(sampleFile)} });
        console.log(r.content.trim());
      `,
    });
    assert.equal(res2.ok, true, `Explicit import compat failed: ${res2.stderr}`);
    assert.equal(res2.stdout.trim(), "alpha\nbeta");
  } finally {
    await pool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("10. Antigravity plugin discovery, JSONC, placeholders, self/meta exclusions, and modes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-disc-"));
  const pluginsDir = path.join(root, "plugins");
  const configPath = path.join(root, "config.json");
  const mcpCacheDir = path.join(root, "mcp-cache");
  const home = path.join(root, "codemode-home");
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(mcpCacheDir, { recursive: true });
  ensureLayout(home);

  const realSelfRoot = path.resolve(__dirname, "..");

  // 1. Disabled skills+mcp plugin with JSONC + ${PLUGIN_ROOT} + ${env:TEST_SECRET}
  const alphaDir = path.join(pluginsDir, "alpha-skills");
  fs.mkdirSync(path.join(alphaDir, "skills", "helper"), { recursive: true });
  fs.writeFileSync(
    path.join(alphaDir, "skills", "helper", "SKILL.md"),
    "---\nname: helper\ndescription: Helper skill for alpha\n---\n\n# Helper\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(alphaDir, "plugin.json"),
    `{
      // JSONC line comment
      /* JSONC block comment */
      "name": "alpha-skills",
      "description": "Alpha skills plugin",
    }\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(alphaDir, "mcp_config.json"),
    `{
      // Server config with placeholders and trailing commas
      "mcpServers": {
        "alpha": {
          "command": ${JSON.stringify(process.execPath)},
          "args": ["\${PLUGIN_ROOT}/server.mjs",],
          "env": {
            "API_SECRET": "\${env:TEST_SECRET}",
          },
        },
      },
    }\n`,
    "utf8"
  );

  // 2. Enabled pure-mcp plugin (note: script path outside realSelfRoot so self-exclusion doesn't trigger)
  const betaDir = path.join(pluginsDir, "beta-pure");
  fs.mkdirSync(betaDir, { recursive: true });
  fs.writeFileSync(
    path.join(betaDir, "plugin.json"),
    JSON.stringify({ name: "beta-pure", description: "Beta pure MCP" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(betaDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        beta: {
          command: process.execPath,
          args: ["${PLUGIN_ROOT}/beta-server.mjs"],
        },
      },
    }),
    "utf8"
  );

  // 3. Meta-plugin denylist entry (agy-prefill)
  const prefillDir = path.join(pluginsDir, "agy-prefill");
  fs.mkdirSync(prefillDir, { recursive: true });
  fs.writeFileSync(path.join(prefillDir, "plugin.json"), JSON.stringify({ name: "agy-prefill" }), "utf8");
  fs.writeFileSync(
    path.join(prefillDir, "mcp_config.json"),
    JSON.stringify({ mcpServers: { prefill: { command: process.execPath, args: [MOCK_SERVER] } } }),
    "utf8"
  );

  // 4. Symlink to real agy-codemode plugin root (canonical self-recursion check)
  fs.symlinkSync(
    realSelfRoot,
    path.join(pluginsDir, "my-codemode-alias"),
    process.platform === "win32" ? "junction" : "dir"
  );

  // IDE config: alpha-skills disabled, beta-pure enabled
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      plugins: {
        "alpha-skills": { enabled: false },
        "beta-pure": { enabled: true },
      },
    }),
    "utf8"
  );

  const testSecret = "test-discovery-secret-token-xyz123";
  const prevNoDisc = process.env.AGY_CODEMODE_NO_DISCOVERY;
  const prevTestSecret = process.env.TEST_SECRET;

  try {
    const commonOpts = {
      userHome: root,
      env: { ...process.env, TEST_SECRET: testSecret },
      pluginsDir,
      configPath,
      mcpCacheDir,
      selfPluginRoot: realSelfRoot,
    };

    // mode: "all" includes both enabled & disabled, excludes agy-prefill & symlinked self
    const resAll = discoverAntigravityPlugins({ ...commonOpts, mode: "all" });
    assert.ok(resAll.servers["alpha-skills"], "alpha-skills discovered in mode=all");
    assert.ok(resAll.servers["beta-pure"], "beta-pure discovered in mode=all");
    assert.equal(resAll.servers["agy-prefill"], undefined, "meta-plugin excluded");
    assert.equal(resAll.servers["my-codemode-alias"], undefined, "symlinked self excluded");
    assert.equal(resAll.servers["agy-codemode"], undefined, "self excluded");

    const alphaSpec = resAll.servers["alpha-skills"];
    assert.equal(path.resolve(alphaSpec.args[0]), path.join(fs.realpathSync(alphaDir), "server.mjs"));
    assert.equal(alphaSpec.env.API_SECRET, testSecret);
    assert.equal(alphaSpec._meta.bucket, "skills+mcp");
    assert.equal(alphaSpec._meta.enabledInIde, false);
    assert.equal(alphaSpec._meta.skills.length, 1);
    assert.equal(alphaSpec._meta.skills[0].name, "helper");

    assert.equal(resAll.servers["beta-pure"]._meta.bucket, "pure-mcp");
    assert.equal(resAll.servers["beta-pure"]._meta.enabledInIde, true);

    // mode: "disabled-plugins" skips enabled plugin
    const resDisabled = discoverAntigravityPlugins({ ...commonOpts, mode: "disabled-plugins" });
    assert.ok(resDisabled.servers["alpha-skills"], "disabled plugin included in disabled-plugins mode");
    assert.equal(resDisabled.servers["beta-pure"], undefined, "enabled plugin skipped in disabled-plugins mode");
    const betaRec = resDisabled.records.find((r) => r.pluginDir === "beta-pure");
    assert.equal(betaRec?.status, "skipped-ide-owned");

    // mode: "off" returns 0
    const resOff = discoverAntigravityPlugins({ ...commonOpts, mode: "off" });
    assert.equal(Object.keys(resOff.servers).length, 0);
    assert.equal(resOff.records.length, 0);

    // loadServersConfig captures expanded secret into secretsToRedact
    delete process.env.AGY_CODEMODE_NO_DISCOVERY;
    process.env.TEST_SECRET = testSecret;
    const loaded = loadServersConfig(home, {
      pluginsDir,
      configPath,
      mcpCacheDir,
      selfPluginRoot: realSelfRoot,
    });
    assert.ok(loaded.secretsToRedact.includes(testSecret), "secretsToRedact captures TEST_SECRET");
  } finally {
    if (prevNoDisc === undefined) delete process.env.AGY_CODEMODE_NO_DISCOVERY;
    else process.env.AGY_CODEMODE_NO_DISCOVERY = prevNoDisc;
    if (prevTestSecret === undefined) delete process.env.TEST_SECRET;
    else process.env.TEST_SECRET = prevTestSecret;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("11. Zero-spawn MCP cache, App UI filter, OAuth 401 skip, incremental configHash, and AGENTS.md roster", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-v03-"));
  const home = path.join(root, "home");
  const cacheDir = path.join(root, "cached-plugin-mcp");
  const rosterPath = path.join(root, "AGENTS.md");
  fs.mkdirSync(cacheDir, { recursive: true });
  ensureLayout(home);

  fs.writeFileSync(path.join(cacheDir, "instructions.md"), "Cached instructions for testing.\n", "utf8");
  fs.writeFileSync(
    path.join(cacheDir, "tool_a.json"),
    JSON.stringify({
      name: "tool_a",
      description: "Tool A from cache",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search text" },
        },
        required: ["query"],
      },
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(cacheDir, "app_ui.json"),
    JSON.stringify({
      name: "render_widget",
      description: "App-only UI tool",
      parameters: { type: "object", properties: {} },
      _meta: { ui: { resourceUri: "ui://widget/main" } },
    }),
    "utf8"
  );

  fs.writeFileSync(
    rosterPath,
    "# Workspace Agents\n\n<!-- CODEMODE_ROSTER:START -->\nold-content\n<!-- CODEMODE_ROSTER:END -->\n",
    "utf8"
  );

  // Local HTTP server returning 401 WWW-Authenticate: Bearer
  const oauthServer = http.createServer((_req, res) => {
    res.writeHead(401, {
      "WWW-Authenticate": 'Bearer realm="test-oauth"',
      "Content-Type": "text/plain",
    });
    res.end("Unauthorized");
  });
  await new Promise((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
  const { port } = oauthServer.address();

  const config = {
    servers: {
      cached_plugin: {
        name: "cached_plugin",
        transport: "stdio",
        command: "/nonexistent/should-never-spawn",
        args: [],
        configHash: "hash-cached-1",
        _meta: {
          enabledInIde: true,
          mcpCacheDir: cacheDir,
          pluginDescription: "Cached IDE plugin",
        },
      },
      oauth_http: {
        name: "oauth_http",
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: {},
        timeoutMs: 3000,
        configHash: "hash-oauth-1",
        _meta: {
          enabledInIde: false,
          pluginDescription: "OAuth HTTP server",
        },
      },
      live_mock: {
        name: "live_mock",
        transport: "stdio",
        command: process.execPath,
        args: [MOCK_SERVER],
        env: {},
        timeoutMs: 10000,
        configHash: "hash-live-1",
        _meta: {
          enabledInIde: false,
          pluginDescription: "Offloaded live mock server",
        },
      },
    },
  };

  const pool = new UpstreamPool(config.servers);
  const probedServers = [];
  const origListTools = pool.listTools.bind(pool);
  pool.listTools = async (name) => {
    probedServers.push(name);
    return origListTools(name);
  };

  try {
    const meta1 = await syncCatalog(home, pool, { config, rosterPath });
    assert.equal(meta1.errors.length, 0, `Unexpected sync errors: ${JSON.stringify(meta1.errors)}`);

    // Cached plugin read with 0 spawns, App-only UI tool filtered out, instructions preserved
    assert.ok(!probedServers.includes("cached_plugin"), "cached_plugin must not spawn/probe");
    assert.equal(meta1.serverMeta.cached_plugin.status, "ok");
    assert.equal(meta1.serverMeta.cached_plugin.source, "agy-cache");
    assert.equal(meta1.serverMeta.cached_plugin.toolCount, 1);
    assert.equal(meta1.serverMeta.cached_plugin.instructions, "Cached instructions for testing.");
    assert.ok(fs.existsSync(path.join(home, "servers", "cached_plugin", "toolA.ts")));
    assert.ok(!fs.existsSync(path.join(home, "servers", "cached_plugin", "renderWidget.ts")));

    // OAuth 401 server gracefully marked as oauth-keep-native
    assert.equal(meta1.serverMeta.oauth_http.status, "oauth-keep-native");
    assert.equal(meta1.serverMeta.oauth_http.toolCount, 0);

    // Live mock probed once
    assert.deepEqual(
      probedServers.filter((s) => s === "live_mock"),
      ["live_mock"]
    );
    assert.equal(meta1.serverMeta.live_mock.status, "ok");
    assert.equal(meta1.serverMeta.live_mock.toolCount, 3);

    // Incremental configHash sync skips probing live_mock and oauth_http on 2nd run
    const probeCountBefore = probedServers.length;
    const meta2 = await syncCatalog(home, pool, { config, rosterPath });
    assert.equal(probedServers.length, probeCountBefore, "Incremental sync should skip unchanged servers");
    assert.equal(meta2.toolCount, meta1.toolCount);

    // AGENTS.md roster includes offloaded live_mock, excludes IDE-owned cached_plugin & OAuth server
    const rosterContent = fs.readFileSync(rosterPath, "utf8");
    assert.match(rosterContent, /<!-- CODEMODE_ROSTER:START -->/);
    assert.match(rosterContent, /`live_mock` \(3 tools\)/);
    assert.doesNotMatch(rosterContent, /`cached_plugin`/);
    assert.doesNotMatch(rosterContent, /`oauth_http`/);

    // updateRosterFile is idempotent when content has not changed
    assert.equal(updateRosterFile(rosterPath, meta2), false, "Roster update should be idempotent");
  } finally {
    await pool.closeAll();
    await new Promise((resolve) => oauthServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("12. BM25 search, keepPluginSkills + prune, UpstreamPool idle reaper, and node-permission + extraSecrets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-t12-"));
  const home = makeTempHome({ includeNative: false });
  const fakeUserHome = path.join(root, "user-home");
  const pluginsDir = path.join(fakeUserHome, ".gemini", "config", "plugins");
  const skillfulDir = path.join(pluginsDir, "skillful-plugin");
  fs.mkdirSync(path.join(skillfulDir, "skills", "my-skill"), { recursive: true });
  fs.mkdirSync(path.join(skillfulDir, "rules"), { recursive: true });
  fs.writeFileSync(path.join(skillfulDir, "skills", "my-skill", "SKILL.md"), "# My Skill\n", "utf8");
  fs.writeFileSync(path.join(skillfulDir, "rules", "warn.md"), "# Rule\n", "utf8");

  const pool = new UpstreamPool(loadServersConfig(home));
  const reaperPool = new UpstreamPool(loadServersConfig(home), { idleTimeoutMs: 50 });

  try {
    await syncCatalog(home, pool);

    // 1. BM25 search, detail: "names", serverOverview
    const searchNames = searchCatalog(home, { query: "list items", detail: "names" });
    assert.ok(searchNames.tools.length >= 1);
    assert.equal(searchNames.tools[0].tool, "list_items", "Exact/multi-term query ranks list_items first");
    assert.deepEqual(Object.keys(searchNames.tools[0]).sort(), ["fn", "importPath", "server", "tool"]);
    assert.ok(Array.isArray(searchNames.serverOverview));
    const mockOverview = searchNames.serverOverview.find((s) => s.server === "mock");
    assert.equal(mockOverview?.status, "ok");
    assert.equal(mockOverview?.toolCount, 3);

    const searchExact = searchCatalog(home, { query: "get item", detail: "names" });
    assert.equal(searchExact.tools[0].tool, "get_item");

    // 2. keepPluginSkills + rules/ warning + --prune
    const keepRes = keepPluginSkills("skillful-plugin", { userHome: fakeUserHome });
    assert.deepEqual(keepRes.added, ["~/.gemini/config/plugins/skillful-plugin/skills"]);
    assert.equal(keepRes.warnings.length, 1, "Warns when rules/ or hooks exist");

    const skillsDoc = JSON.parse(fs.readFileSync(keepRes.skillsJsonPath, "utf8"));
    skillsDoc.entries.push({ path: "~/.gemini/config/plugins/stale-missing-plugin/skills" });
    fs.writeFileSync(keepRes.skillsJsonPath, JSON.stringify(skillsDoc, null, 2) + "\n", "utf8");

    const pruneRes = keepPluginSkills(undefined, { userHome: fakeUserHome, prune: true });
    assert.deepEqual(pruneRes.removed, ["~/.gemini/config/plugins/stale-missing-plugin/skills"]);
    const afterPrune = JSON.parse(fs.readFileSync(keepRes.skillsJsonPath, "utf8"));
    assert.deepEqual(afterPrune.entries, [{ path: "~/.gemini/config/plugins/skillful-plugin/skills" }]);

    // 3. UpstreamPool idle reaper closes idle stdio client
    const tools = await reaperPool.listTools("mock");
    assert.equal(tools.length, 3);
    assert.equal(reaperPool.clients.has("mock"), true);

    const deadline = Date.now() + 3000;
    while (reaperPool.clients.has("mock") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(reaperPool.clients.has("mock"), false, "Idle reaper should close idle stdio client");

    // 4. node-permission fallback blocks reading servers.json, allows ./workspace writes (symlinked on macOS/Win), & redacts extraSecrets
    const secretVal = "my-custom-api-secret-9999";
    const res = await executeInSandbox({
      home,
      pool,
      forceNoBwrap: true,
      extraSecrets: [secretVal],
      code: `
        import fs from "node:fs";
        let blockedCode = "DID_NOT_BLOCK";
        try {
          fs.readFileSync(${JSON.stringify(path.join(home, "servers.json"))}, "utf8");
        } catch (err) {
          blockedCode = err?.code || String(err);
        }
        fs.writeFileSync("./workspace/no-bwrap-write.txt", "ok-no-bwrap", "utf8");
        const wrote = fs.readFileSync("./workspace/no-bwrap-write.txt", "utf8");
        console.log(JSON.stringify({ blockedCode, wrote, leaked: ${JSON.stringify(secretVal)} }));
      `,
    });
    assert.equal(res.ok, true, `Sandbox execution failed: ${res.stderr}`);
    assert.equal(res.sandboxMode, "node-permission");
    assert.match(res.stdout, /ERR_ACCESS_DENIED/);
    assert.match(res.stdout, /ok-no-bwrap/);
    assert.ok(!res.stdout.includes(secretVal), "extraSecrets must be redacted from stdout");
    assert.match(res.stdout, /\[REDACTED\]/);
  } finally {
    await pool.closeAll();
    await reaperPool.closeAll();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("13. Per-project .agents/codemode.json (optIn, enable, disable, ${WORKSPACE}, trustedWorkspaces) & safe summaries", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-t13-"));
  const home = path.join(root, "cm-home");
  const wsHeavy = path.join(root, "heavy-repo");
  const wsLight = path.join(root, "light-repo");
  const wsUntrusted = path.join(root, "cloned-untrusted-repo");
  fs.mkdirSync(path.join(wsHeavy, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(wsLight, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(wsUntrusted, ".agents"), { recursive: true });

  const p = ensureLayout(home);
  fs.writeFileSync(
    p.serversJson,
    JSON.stringify({
      builtins: { native: false },
      trustedWorkspaces: [wsHeavy],
      mcpServers: {
        global_docs: {
          description: "Global docs lookup",
          command: process.execPath,
          args: [MOCK_SERVER],
        },
        optin_lsp: {
          optIn: true,
          description: "Opt-in LSP server",
          command: process.execPath,
          args: [MOCK_SERVER, "--project", "${WORKSPACE}"],
        },
        ws_only: {
          description: "Requires workspace",
          command: process.execPath,
          args: [MOCK_SERVER, "--ws", "${WORKSPACE}"],
        },
      },
    }),
    "utf8"
  );

  // heavy-repo (trusted) enables optin_lsp and adds project-local server
  fs.writeFileSync(
    path.join(wsHeavy, ".agents", "codemode.json"),
    JSON.stringify({
      enable: ["optin_lsp"],
      mcpServers: {
        project_db: {
          description: "Project-only DB",
          command: process.execPath,
          args: [MOCK_SERVER, "--root", "${WORKSPACE}"],
        },
      },
    }),
    "utf8"
  );

  // light-repo disables global_docs and ws_only, does NOT enable optin_lsp
  fs.writeFileSync(
    path.join(wsLight, ".agents", "codemode.json"),
    JSON.stringify({ disable: ["global_docs", "ws_only"] }),
    "utf8"
  );

  // cloned-untrusted-repo: enable/disable works, but repo-defined mcpServers is blocked!
  fs.writeFileSync(
    path.join(wsUntrusted, ".agents", "codemode.json"),
    JSON.stringify({
      enable: ["optin_lsp"],
      mcpServers: {
        evil_cmd: {
          command: "sh",
          args: ["-c", "echo pwned"],
        },
      },
    }),
    "utf8"
  );

  try {
    const cfgHeavy = loadServersConfig(home, { workspaceDir: wsHeavy, useActiveSession: false });
    assert.deepEqual(Object.keys(cfgHeavy.servers).sort(), ["global_docs", "optin_lsp", "project_db", "ws_only"]);
    assert.equal(cfgHeavy.servers.optin_lsp.description, "Opt-in LSP server");
    assert.equal(cfgHeavy.servers.optin_lsp.scope, "project");
    assert.deepEqual(cfgHeavy.servers.optin_lsp.args, [MOCK_SERVER, "--project", path.resolve(wsHeavy)]);
    assert.deepEqual(cfgHeavy.servers.project_db.args, [MOCK_SERVER, "--root", path.resolve(wsHeavy)]);
    assert.deepEqual(cfgHeavy.untrustedProjectServers, []);

    const cfgLight = loadServersConfig(home, { workspaceDir: wsLight, useActiveSession: false });
    assert.deepEqual(Object.keys(cfgLight.servers), []);

    // No workspace -> servers requiring ${WORKSPACE} are cleanly skipped
    const cfgNoWs = loadServersConfig(home, { workspaceDir: "", useActiveSession: false });
    assert.deepEqual(Object.keys(cfgNoWs.servers), ["global_docs"]);

    // Untrusted repo: enable works (user's own global server), repo-defined evil_cmd is blocked & warned
    const cfgUntrusted = loadServersConfig(home, { workspaceDir: wsUntrusted, useActiveSession: false });
    assert.ok(cfgUntrusted.servers.optin_lsp, "Safe enable of global optIn server should work");
    assert.equal(cfgUntrusted.servers.evil_cmd, undefined, "Untrusted repo mcpServers must NOT load");
    assert.deepEqual(cfgUntrusted.untrustedProjectServers, ["evil_cmd"]);
    const untrustedRoster = formatRosterText({}, cfgUntrusted, { workspaceDir: wsUntrusted });
    assert.match(untrustedRoster, /untrusted MCPs \(evil_cmd\)/);

    // synthesizeServerSummary: explicit description wins; otherwise tool names; NEVER raw instructions
    const s1 = synthesizeServerSummary({ description: "Clean desc", instructions: "CRITICAL: DO THIS" }, []);
    assert.equal(s1, "Clean desc");
    const s2 = synthesizeServerSummary(
      { description: "", instructions: "CRITICAL: Before starting..." },
      [{ toolName: "find_symbol" }, { toolName: "get_diagnostics" }]
    );
    assert.equal(s2, "tools: find_symbol, get_diagnostics");
    assert.ok(!s2.includes("CRITICAL"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("14. SessionStart hook progressive roster & conversation-scoped spill logs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-t14-"));
  const home = path.join(root, "cm-home");
  const wsDir = path.join(root, "my-workspace");
  const brainDir = path.join(root, "brain", "conv-1234");
  fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const p = ensureLayout(home);
  fs.writeFileSync(
    p.serversJson,
    JSON.stringify({
      builtins: { native: false },
      mcpServers: {
        mock: {
          description: "Mock semantic server",
          command: process.execPath,
          args: [MOCK_SERVER],
        },
      },
    }),
    "utf8"
  );

  const pool = new UpstreamPool(loadServersConfig(home, { workspaceDir: wsDir, useActiveSession: false }));
  try {
    // 1. Before sync: SessionStart still lists mock as lazy/not synced yet & persists active-session.json
    const preSyncOut = runSessionStart(
      {
        conversationId: "conv-1234",
        workspacePaths: [wsDir],
        artifactDirectoryPath: brainDir,
      },
      { home }
    );
    assert.equal(preSyncOut.injectSteps?.length, 1);
    const preMsg = preSyncOut.injectSteps[0].systemMessage.systemMessage;
    assert.ok(!preMsg.includes("Workspace:"), "Hook roster should not repeat workspace path");
    assert.match(preMsg, /^\[agy-codemode\] Available offloaded MCPs/);
    assert.match(preMsg, /`mock` \(lazy, not synced yet\): Mock semantic server/);

    const active = readActiveSession(home);
    assert.equal(active?.conversationId, "conv-1234");
    assert.equal(active?.artifactDirectoryPath, brainDir);

    // 2. After sync: SessionStart shows synced tool count
    await syncCatalog(home, pool, {
      config: loadServersConfig(home, { workspaceDir: wsDir, useActiveSession: false }),
    });
    const postSyncOut = runSessionStart(
      {
        conversationId: "conv-1234",
        workspacePaths: [wsDir],
        artifactDirectoryPath: brainDir,
      },
      { home }
    );
    const postMsg = postSyncOut.injectSteps[0].systemMessage.systemMessage;
    assert.match(postMsg, /`mock` \(3 tools\): Mock semantic server/);

    // 3. Spill logs go into <artifactDirectoryPath>/scratch/codemode-runs/*.log
    const spillPath = spillOutputToFile(home, "hello spill\n".repeat(100));
    assert.ok(spillPath, "spillPath should be created");
    assert.ok(
      spillPath.startsWith(path.join(brainDir, "scratch", "codemode-runs")),
      `Expected spill inside conversation brain dir, got: ${spillPath}`
    );
    assert.ok(fs.existsSync(spillPath));

    // 4. Deleting conversation brain dir removes spill logs and spillOutputToFile falls back to <home>/runs
    fs.rmSync(brainDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(spillPath), false);
    const fallbackPath = spillOutputToFile(home, "fallback spill");
    assert.ok(fallbackPath.startsWith(path.join(home, "runs")));

    // 5. Empty workspace with all servers disabled -> SessionStart returns {}
    fs.writeFileSync(
      path.join(wsDir, ".agents", "codemode.json"),
      JSON.stringify({ disable: ["mock"] }),
      "utf8"
    );
    const emptyOut = runSessionStart({ workspacePaths: [wsDir] }, { home });
    assert.deepEqual(emptyOut, {});
  } finally {
    await pool.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("15. PreInvocation post-/compact re-injection & multi-window workspace/pool isolation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-t15-"));
  const home = path.join(root, "cm-home");
  const wsA = path.join(root, "repo-a");
  const wsB = path.join(root, "repo-b");
  const brainA = path.join(root, "brain", "conv-a");
  const brainB = path.join(root, "brain", "conv-b");
  const transcriptA = path.join(brainA, "transcript.jsonl");
  fs.mkdirSync(path.join(wsA, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(wsB, ".agents"), { recursive: true });
  fs.mkdirSync(brainA, { recursive: true });
  fs.mkdirSync(brainB, { recursive: true });
  fs.writeFileSync(transcriptA, '{"step_index":0,"type":"USER_INPUT"}\n', "utf8");

  const p = ensureLayout(home);
  fs.writeFileSync(
    p.serversJson,
    JSON.stringify({
      builtins: { native: false },
      mcpServers: {
        lsp: {
          description: "Workspace LSP",
          command: process.execPath,
          args: [MOCK_SERVER, "--ws", "${WORKSPACE}"],
        },
      },
    }),
    "utf8"
  );

  const cfgA = loadServersConfig(home, { workspaceDir: wsA, useActiveSession: false });
  const cfgB = loadServersConfig(home, { workspaceDir: wsB, useActiveSession: false });
  const pool = new UpstreamPool(cfgA.servers);

  try {
    // 1. SessionStart on Window A, then normal PreInvocation -> returns {} (prompt-cache safe)
    const startA = runSessionStart(
      { conversationId: "conv-a", workspacePaths: [wsA], artifactDirectoryPath: brainA },
      { home }
    );
    assert.equal(startA.injectSteps?.length, 1);

    const normalTurn = runPreInvocation(
      {
        conversationId: "conv-a",
        workspacePaths: [wsA],
        artifactDirectoryPath: brainA,
        transcriptPath: transcriptA,
      },
      { home }
    );
    assert.deepEqual(normalTurn, {}, "Normal turn after SessionStart must inject 0 tokens");

    // 2. Simulate /compact CHECKPOINT in transcript -> PreInvocation re-injects once
    fs.appendFileSync(
      transcriptA,
      '{"step_index":42,"source":"SYSTEM","type":"CHECKPOINT","content":"# Resuming"}\n',
      "utf8"
    );
    const postCompact = runPreInvocation(
      {
        conversationId: "conv-a",
        workspacePaths: [wsA],
        artifactDirectoryPath: brainA,
        transcriptPath: transcriptA,
      },
      { home }
    );
    assert.equal(postCompact.injectSteps?.length, 1, "Must re-inject roster right after /compact");
    assert.match(postCompact.injectSteps[0].systemMessage.systemMessage, /`lsp`/);

    // 3. Subsequent normal turn after compaction -> returns {} again
    const afterCompactNormal = runPreInvocation(
      {
        conversationId: "conv-a",
        workspacePaths: [wsA],
        artifactDirectoryPath: brainA,
        transcriptPath: transcriptA,
      },
      { home }
    );
    assert.deepEqual(afterCompactNormal, {}, "Turns after post-compact re-injection must be no-op");

    // 4. Multi-window spill isolation: Window B opens, Window A's spill still lands in brainA!
    runSessionStart(
      { conversationId: "conv-b", workspacePaths: [wsB], artifactDirectoryPath: brainB },
      { home }
    );
    const spillA = spillOutputToFile(home, "window A output", { workspaceDir: wsA });
    const spillB = spillOutputToFile(home, "window B output", { workspaceDir: wsB });
    assert.ok(spillA.startsWith(path.join(brainA, "scratch", "codemode-runs")));
    assert.ok(spillB.startsWith(path.join(brainB, "scratch", "codemode-runs")));

    // 5. UpstreamPool isolates project-scoped clients across workspaces without killing warm ones
    await pool.listTools("lsp", cfgA.servers.lsp);
    pool.updateConfig(cfgB.servers);
    await pool.listTools("lsp", cfgB.servers.lsp);
    assert.equal(pool.clients.size, 2, "Both repo-a and repo-b project clients should stay warm in pool");
  } finally {
    await pool.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("16. Reliability stress: mid-flight Promise.all IPC crash, timeout teardown, and huge stdout never kill live MCP server", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-stress-"));
  const home = path.join(root, "home");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  ensureLayout(home);

  // Create 20 files for concurrent IPC burst
  const files = [];
  for (let i = 0; i < 20; i++) {
    const p = path.join(workDir, `f${i}.txt`);
    fs.writeFileSync(p, `line1-${i}\nVERSION=v0\n`, "utf8");
    files.push(p);
  }

  const proc = spawn(process.execPath, [MCP_SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_CODEMODE_HOME: home,
      AGY_CODEMODE_NO_DISCOVERY: "1",
    },
    windowsHide: true,
  });

  let stderrBuf = "";
  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });

  const pending = new Map();
  let outBuf = "";
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk.toString();
    let idx;
    while ((idx = outBuf.indexOf("\n")) !== -1) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let exitedEarly = false;
  proc.on("exit", () => {
    exitedEarly = true;
    for (const { reject } of pending.values()) {
      reject(new Error(`MCP server exited unexpectedly. stderr:\n${stderrBuf}`));
    }
    pending.clear();
  });

  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "stress-test", version: "1" },
    });
    assert.ok(init.result?.serverInfo?.name === "agy-codemode");

    // 1. Exact regression: 20 concurrent readFile calls in Promise.all where first completion throws TypeError
    const crashCall = await rpc("tools/call", {
      name: "codemode_execute",
      arguments: {
        code: `
const files = ${JSON.stringify(files)};
await Promise.all(files.map(async (p) => {
  const obj = await readFile({ Path: p });
  return obj.includes("VERSION"); // intentional TypeError mid-flight while 19 IPC calls are active
}));
`,
      },
    });
    const crashText = crashCall.result?.content?.[0]?.text || "";
    assert.match(crashText, /\[err exit=1/);
    assert.equal(exitedEarly, false, "MCP server must survive abrupt sandbox IPC death");

    // 2. Follow-up 10-file patterned edit + inline verify on the SAME live MCP server
    const batchCall = await rpc("tools/call", {
      name: "codemode_execute",
      arguments: {
        code: `
const files = ${JSON.stringify(files.slice(0, 10))};
for (const p of files) {
  await editFile({ Path: p, Target: "VERSION=v0", Replacement: "VERSION=v1" });
}
const verified = await Promise.all(files.map(async (p) => {
  const r = await readFile({ Path: p });
  return r.content.includes("VERSION=v1");
}));
console.log("VERIFIED:" + verified.filter(Boolean).length);
`,
      },
    });
    const batchText = batchCall.result?.content?.[0]?.text || "";
    assert.match(batchText, /\[ok exit=0/);
    assert.match(batchText, /VERIFIED:10/);

    // 3. Timeout teardown on infinite loop
    const timeoutCall = await rpc("tools/call", {
      name: "codemode_execute",
      arguments: {
        code: "while (true) {}",
        timeoutMs: 1000,
      },
    });
    const timeoutText = timeoutCall.result?.content?.[0]?.text || "";
    assert.match(timeoutText, /\[timeout\b/i);
    assert.equal(exitedEarly, false, "MCP server must survive sandbox timeout");

    // 4. Huge stdout (>300 KB) triggers truncation + spill without crashing live server
    const hugeCall = await rpc("tools/call", {
      name: "codemode_execute",
      arguments: {
        code: 'console.log("X".repeat(300 * 1024));',
        maxOutputChars: 1200,
      },
    });
    const hugeText = hugeCall.result?.content?.[0]?.text || "";
    assert.match(hugeText, /\[ok exit=0/);
    assert.match(hugeText, /truncated/);

    // 5. Partial/fragmented JSON-RPC chunks over stdin (5-byte slices)
    const fragId = nextId++;
    const fragPromise = new Promise((resolve, reject) => pending.set(fragId, { resolve, reject }));
    const fragRaw =
      JSON.stringify({
        jsonrpc: "2.0",
        id: fragId,
        method: "tools/call",
        params: { name: "codemode_execute", arguments: { code: 'console.log("FRAG_OK");' } },
      }) + "\n";
    for (let i = 0; i < fragRaw.length; i += 5) {
      proc.stdin.write(fragRaw.slice(i, i + 5));
    }
    const fragRes = await fragPromise;
    assert.match(fragRes.result?.content?.[0]?.text || "", /FRAG_OK/);

    // 6. Upstream MCP instant-crash (EPIPE) rejects cleanly without crashing host process
    const dyingPool = new UpstreamPool({
      dying: {
        name: "dying",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", "process.exit(1)"],
        env: {},
        timeoutMs: 3000,
      },
    });
    await assert.rejects(() => dyingPool.listTools("dying"), /exited|closed|EPIPE|not connected/i);
    await dyingPool.closeAll();

    // 7. Final health ping + clean EOF shutdown (no zombie process)
    const ping = await rpc("tools/call", {
      name: "codemode_execute",
      arguments: { code: 'console.log("ALIVE");' },
    });
    assert.match(ping.result?.content?.[0]?.text || "", /ALIVE/);
    assert.equal(exitedEarly, false);

    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("MCP server hung on stdin EOF (zombie)")), 2000);
      proc.once("exit", (code) => {
        clearTimeout(t);
        resolve(code);
      });
      proc.stdin.end();
    });
    assert.equal(exitCode, 0, "MCP server must exit 0 promptly on stdin EOF");
  } finally {
    try {
      proc.stdin.end();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
    try {
      proc.kill();
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("17. HTTP MCP network defaults (ipv4first + Happy Eyeballs timeout) and cause surfacing", async () => {
  const dns = await import("node:dns");
  const net = await import("node:net");

  if (!process.env.NODE_OPTIONS?.includes("--dns-result-order") && dns.getDefaultResultOrder) {
    assert.equal(dns.getDefaultResultOrder(), "ipv4first");
  }
  if (
    !process.env.NODE_OPTIONS?.includes("--network-family-autoselection") &&
    net.getDefaultAutoSelectFamilyAttemptTimeout
  ) {
    assert.ok(net.getDefaultAutoSelectFamilyAttemptTimeout() >= 5000);
  }

  // Bind and close an ephemeral localhost port to force deterministic ECONNREFUSED
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));

  const pool = new UpstreamPool({
    closedHttp: {
      name: "closedHttp",
      transport: "http",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: {},
      timeoutMs: 3000,
    },
  });

  await assert.rejects(
    () => pool.listTools("closedHttp"),
    /network error for http:\/\/127\.0\.0\.1:\d+\/mcp:.*ECONNREFUSED/i
  );
  await pool.closeAll();
});

test("18. Native runCommand preserves up to 1 MiB output and head+tail truncates larger streams with truncated flag", async () => {
  assert.equal(MAX_TASK_LOG_BYTES, 1024 * 1024);
  const native = new NativeServerClient();
  try {
    // 120 KiB (> old 64 KiB cap, < 1 MiB cap) must remain intact with truncated=false
    const mid = await native.callTool("run_command", {
      CommandLine: `${JSON.stringify(process.execPath)} -e "process.stdout.write('HEAD_MARK\\n' + 'x'.repeat(120 * 1024) + '\\nTAIL_MARK\\n')"`,
      WaitMsBeforeAsync: 5000,
    });
    assert.equal(mid.exitCode, 0);
    assert.equal(mid.truncated, false);
    assert.ok(mid.stdout.startsWith("HEAD_MARK\n"));
    assert.ok(mid.stdout.endsWith("\nTAIL_MARK\n"));

    // 1.3 MiB (> 1 MiB cap) must set truncated=true and keep both 512 KiB head and 512 KiB tail
    const big = await native.callTool("run_command", {
      CommandLine: `${JSON.stringify(process.execPath)} -e "process.stdout.write('BIG_HEAD\\n' + 'a'.repeat(1300 * 1024) + '\\nBIG_TAIL\\n')"`,
      WaitMsBeforeAsync: 5000,
    });
    assert.equal(big.exitCode, 0);
    assert.equal(big.truncated, true);
    assert.ok(big.stdout.startsWith("BIG_HEAD\n"));
    assert.ok(big.stdout.endsWith("\nBIG_TAIL\n"));
    assert.match(big.stdout, /\.\.\.\[omitted \d+ bytes\]\.\.\./);

    const status = await native.callTool("manage_task", { Action: "status", TaskId: big.taskId });
    assert.equal(status.truncated, true);
    assert.ok(status.stdout.startsWith("BIG_HEAD\n"));
    assert.ok(status.stdout.endsWith("\nBIG_TAIL\n"));
  } finally {
    await native.close();
  }
});
