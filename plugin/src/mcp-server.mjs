#!/usr/bin/env node
import { ensureLayout, getCodemodeHome, loadServersConfig, readActiveSession } from "./config.mjs";
import { readCatalog, searchCatalog, syncCatalog } from "./codegen.mjs";
import { formatExecuteResult, formatSearchResult } from "./format.mjs";
import { executeInSandbox } from "./sandbox.mjs";
import { UpstreamPool } from "./upstream-pool.mjs";

const SERVER_INFO = { name: "agy-codemode", version: "0.4.0" };
const PROTOCOL_VERSION = "2025-03-26";

const TOOLS = [
  {
    name: "codemode_search",
    description:
      "Search upstream MCP tools configured in ~/.gemini/codemode/servers.json (and built-in native helpers) using progressive disclosure. " +
      "Built-in native helpers (readFile, writeFile, editFile, runCommand, manageTask) are already pre-imported as globals in codemode_execute — " +
      "only call codemode_search for upstream MCP servers in servers.json. Returns compact TypeScript signatures and stub paths (./servers/<server>/<tool>.ts). " +
      "Call with resync=true after editing servers.json.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords to match against server names, tool names, descriptions, or parameters. Empty lists all.",
        },
        server: {
          type: "string",
          description: "Optional server name filter.",
        },
        detail: {
          type: "string",
          enum: ["names", "summary", "full"],
          description: "Detail level: 'names' (minimal), 'summary' (signatures + paths, default), or 'full' (full .ts module source).",
        },
        limit: {
          type: "integer",
          description: "Maximum tools to return (default 25, max 100).",
        },
        resync: {
          type: "boolean",
          description: "Force reconnecting to upstream MCP servers and regenerating servers/**/*.ts stubs.",
        },
        workspace: {
          type: "string",
          description: "Optional workspace path to load per-project .agents/codemode.json overrides (defaults to active session workspace).",
        },
      },
    },
  },
  {
    name: "codemode_execute",
    description:
      "Execute a TypeScript/ESM script in an isolated sandbox (bwrap --unshare-net + node --permission). " +
      "Built-in native helpers (readFile, runCommand, manageTask, writeFile, editFile) are pre-imported as globals (no import needed); " +
      "upstream MCP stubs are imported from ./servers/<server>/<tool>.ts. " +
      "HYBRID RULE: Use codemode_execute for multi-file reads, grep/parse/filter, dependent chains/loops, tests, and upstream MCP batches — " +
      "prefer Antigravity's native parallel edit_file/write_file for user-facing file edits so native Undo ('Revert file changes') and diff UI track them. " +
      "TOKEN-EFFICIENCY: Batch with Promise.all(), filter/aggregate inside the script, and console.log ONLY the compact summary. " +
      "Use ./workspace/ for intermediate files and ./skills/<name>.ts for reusable workflows.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "TypeScript/ESM code (top-level await supported). Example: import { listIssues } from './servers/github/listIssues.ts'; const res = await listIssues({ owner: 'a', repo: 'b' }); console.log(JSON.stringify(res));",
        },
        skill: {
          type: "string",
          description: "Optional name of a saved script in ~/.gemini/codemode/skills/<name>.ts to run instead of inline code.",
        },
        timeoutMs: {
          type: "integer",
          description: "Execution timeout in milliseconds (default 30000, max 120000).",
        },
        maxCalls: {
          type: "integer",
          description: "Max upstream MCP calls allowed during this execution (default 50, max 500).",
        },
        redactSecrets: {
          type: "boolean",
          description: "Redact common token/secret patterns from stdout/stderr (default true).",
        },
        maxOutputChars: {
          type: "integer",
          description:
            "Max inline output UTF-8 bytes before tail-biased head+tail truncation and spill-to-file (default 6000, range 500-9500).",
        },
        workspace: {
          type: "string",
          description: "Optional workspace path for per-project .agents/codemode.json MCP scoping (defaults to active session workspace).",
        },
      },
    },
  },
];

const home = getCodemodeHome();
ensureLayout(home);

let currentCfg = loadServersConfig(home);
const pool = new UpstreamPool(currentCfg.servers, {
  idleTimeoutMs: currentCfg.lifecycle?.idleTimeoutMs,
});
let syncPromise = null;

function resolveWorkspaceDir(explicitWorkspace) {
  if (typeof explicitWorkspace === "string" && explicitWorkspace.trim()) {
    return explicitWorkspace.trim();
  }
  const session = readActiveSession(home);
  return session?.workspacePaths?.[0] || "";
}

function refreshConfig(workspaceDir = "") {
  currentCfg = loadServersConfig(home, { workspaceDir: resolveWorkspaceDir(workspaceDir) });
  pool.updateConfig(currentCfg.servers);
  return currentCfg;
}

async function ensureSynced(force = false, workspaceDir = "") {
  if (syncPromise) {
    await syncPromise.catch(() => {});
    if (!force) {
      const cfgAfter = refreshConfig(workspaceDir);
      const catAfter = readCatalog(home);
      if (catAfter.syncedAt && cfgAfter.fingerprint === catAfter.fingerprint) {
        return catAfter;
      }
    }
  }

  const cfg = refreshConfig(workspaceDir);
  const catalog = readCatalog(home);
  const needsSync =
    force ||
    !catalog.syncedAt ||
    cfg.fingerprint !== catalog.fingerprint;

  if (!needsSync) {
    return catalog;
  }

  syncPromise = syncCatalog(home, pool, {
    force,
    config: cfg,
    concurrency: cfg.lifecycle?.syncConcurrency ?? 4,
  }).finally(() => {
    syncPromise = null;
  });

  return syncPromise;
}

async function handleToolCall(name, args = {}) {
  if (name === "codemode_search") {
    const resync = Boolean(args.resync);
    await ensureSynced(resync, args.workspace);
    const detail = args.detail || "summary";
    const result = searchCatalog(home, {
      query: args.query || "",
      server: args.server || "",
      detail,
      limit: Number.isFinite(args.limit) ? args.limit : 25,
    });
    return {
      content: [{ type: "text", text: formatSearchResult(result, { detail }) }],
    };
  }

  if (name === "codemode_execute") {
    const resolvedWs = resolveWorkspaceDir(args.workspace);
    await ensureSynced(false, resolvedWs);
    const activeSpecs = { ...(currentCfg.servers || {}) };
    const result = await executeInSandbox({
      home,
      pool,
      code: args.code,
      skill: args.skill,
      timeoutMs: args.timeoutMs,
      maxCalls: args.maxCalls,
      redactSecrets: args.redactSecrets !== false,
      extraSecrets: currentCfg.secretsToRedact || [],
      serverSpecs: activeSpecs,
    });
    return {
      content: [
        {
          type: "text",
          text: formatExecuteResult(result, {
            home,
            maxOutputChars: args.maxOutputChars,
            workspaceDir: resolvedWs,
          }),
        },
      ],
      isError: !result.ok,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      if (!isNotification) {
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
      }
      try {
        const cfg = refreshConfig();
        const catalog = readCatalog(home);
        if (!catalog.syncedAt || cfg.fingerprint !== catalog.fingerprint) {
          ensureSynced(false).catch(() => {});
        }
      } catch {}
      return;
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "ping") {
      if (!isNotification) sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      if (!isNotification) {
        sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      }
      return;
    }

    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      if (!isNotification) {
        sendMessage({ jsonrpc: "2.0", id, result });
      }
      return;
    }

    if (!isNotification) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (!isNotification) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err?.message || String(err) },
      });
    }
  }
}

let inBuf = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length > 0) {
    let start = 0;
    while (start < inBuf.length && (inBuf[start] === 10 || inBuf[start] === 13)) {
      start++;
    }
    if (start > 0) inBuf = inBuf.subarray(start);
    if (inBuf.length === 0) break;

    if (inBuf.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:")) {
      const headerEnd = inBuf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = inBuf.subarray(0, headerEnd).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        inBuf = inBuf.subarray(headerEnd + 4);
        continue;
      }
      const len = Number.parseInt(m[1], 10);
      const total = headerEnd + 4 + len;
      if (inBuf.length < total) break;
      const body = inBuf.subarray(headerEnd + 4, total).toString("utf8");
      inBuf = inBuf.subarray(total);
      try {
        handleRequest(JSON.parse(body));
      } catch {}
      continue;
    }

    const nl = inBuf.indexOf(10);
    if (nl === -1) break;
    const line = inBuf.subarray(0, nl).toString("utf8").trim();
    inBuf = inBuf.subarray(nl + 1);
    if (line) {
      try {
        handleRequest(JSON.parse(line));
      } catch {}
    }
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(0), 2000);
  forceExit.unref?.();
  try {
    await pool.closeAll();
  } catch {}
  process.exit(0);
}

process.stdout.on("error", () => {});
process.stdin.on("error", shutdown);
process.on("uncaughtException", (err) => {
  try {
    process.stderr.write(`[agy-codemode] uncaughtException: ${err?.stack || err}\n`);
  } catch {}
});
process.on("unhandledRejection", (reason) => {
  try {
    process.stderr.write(`[agy-codemode] unhandledRejection: ${reason?.stack || reason}\n`);
  } catch {}
});

process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
