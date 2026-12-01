#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureLayout, getCodemodeHome, loadServersConfig } from "../src/config.mjs";
import { readCatalog, syncCatalog } from "../src/codegen.mjs";
import { keepPluginSkills } from "../src/discovery.mjs";
import { executeInSandbox, probeBwrap } from "../src/sandbox.mjs";
import { UpstreamPool } from "../src/upstream-pool.mjs";

const cmd = process.argv[2] || "help";
const home = getCodemodeHome();

function getRosterPath(codemodeHome) {
  const defaultUserHome = path.join(os.homedir(), ".gemini", "codemode");
  const resolved = path.resolve(codemodeHome);
  const isDefault =
    resolved === path.resolve(defaultUserHome) &&
    !resolved.startsWith(path.resolve(os.tmpdir()));
  return isDefault
    ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "rules", "AGENTS.md")
    : null;
}

function getDiscoverTip(rec, status) {
  const enabled = Boolean(rec.enabledInIde ?? rec.enabled);
  const bucket = rec.bucket || "";
  const pluginRef = rec.pluginName || (rec.pluginDir ? path.basename(rec.pluginDir) : rec.serverName);
  if (!enabled) return "offloaded to codemode";
  if (status === "oauth-keep-native" || bucket === "oauth-keep-native") {
    return "keep ON (OAuth handled natively)";
  }
  if (status === "mcp-app-ui" || bucket === "mcp-app-ui") {
    return "keep ON (MCP App UI)";
  }
  if (bucket === "pure-mcp") {
    return "safe to toggle OFF in Customizations";
  }
  if (bucket === "skills+mcp") {
    return `keep ON or run keep-skills ${pluginRef} + toggle OFF`;
  }
  return "enabled in IDE";
}

function formatDiscoverTable(records, serverMeta) {
  if (!records || records.length === 0) {
    return "No Antigravity plugin MCPs discovered.";
  }
  const rows = records.map((rec) => {
    const serverName = rec.serverName || rec.pluginName || rec.name || "-";
    const pluginDir = rec.pluginDir || "-";
    const enabled = Boolean(rec.enabledInIde ?? rec.enabled) ? "enabled" : "disabled";
    const bucket = rec.bucket || "-";
    const status = serverMeta?.[serverName]?.status || rec.status || "-";
    const tip = getDiscoverTip(rec, status);
    return { serverName, enabled, bucket, status, pluginDir, tip };
  });

  const headers = {
    serverName: "SERVER",
    enabled: "IDE",
    bucket: "BUCKET",
    status: "STATUS",
    pluginDir: "PLUGIN_DIR",
    tip: "TIP",
  };
  const cols = Object.keys(headers);
  const widths = {};
  for (const col of cols) {
    widths[col] = Math.max(
      headers[col].length,
      ...rows.map((r) => String(r[col]).length)
    );
  }
  const formatRow = (obj) => cols.map((c) => String(obj[c]).padEnd(widths[c])).join("  ");
  return [
    formatRow(headers),
    cols.map((c) => "-".repeat(widths[c])).join("  "),
    ...rows.map(formatRow),
  ].join("\n");
}

async function main() {
  if (cmd === "sync") {
    ensureLayout(home);
    const cfg = loadServersConfig(home);
    const pool = new UpstreamPool(cfg.servers, {
      idleTimeoutMs: cfg.lifecycle?.idleTimeoutMs,
    });
    try {
      const meta = await syncCatalog(home, pool, {
        force: true,
        config: cfg,
        concurrency: cfg.lifecycle?.syncConcurrency ?? 4,
        rosterPath: getRosterPath(home),
      });
      console.log(JSON.stringify(meta, null, 2));
      if (meta.errors.length > 0) process.exitCode = 1;
    } finally {
      await pool.closeAll();
    }
    return;
  }

  if (cmd === "discover") {
    ensureLayout(home);
    const cfg = loadServersConfig(home);
    const catalog = readCatalog(home);
    if (process.argv.includes("--json")) {
      console.log(
        JSON.stringify(
          {
            codemodeHome: home,
            discovery: cfg.discovery,
            discoveredRecords: cfg.discoveredRecords,
          },
          null,
          2
        )
      );
      return;
    }
    console.log(formatDiscoverTable(cfg.discoveredRecords || [], catalog.serverMeta || {}));
    return;
  }

  if (cmd === "keep-skills") {
    const arg = process.argv[3];
    if (!arg) {
      console.error("Usage: agy-codemode keep-skills <plugin> | --prune");
      process.exitCode = 1;
      return;
    }
    const prune = arg === "--prune" || process.argv.includes("--prune");
    const target = arg === "--prune" ? null : arg;
    const res = keepPluginSkills(target, { prune });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "list") {
    const p = ensureLayout(home);
    const cfg = loadServersConfig(home);
    const catalog = readCatalog(home);
    console.log(
      JSON.stringify(
        {
          codemodeHome: p.home,
          serversJson: p.serversJson,
          configuredServers: Object.keys(cfg.servers || {}),
          syncedAt: catalog.syncedAt,
          toolCount: catalog.toolCount,
          tools: (catalog.tools || []).map((t) => ({
            server: t.server,
            tool: t.toolName,
            importPath: t.importPath,
          })),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "doctor") {
    const p = ensureLayout(home);
    const bwrap = probeBwrap();
    const pool = new UpstreamPool({});
    const execRes = await executeInSandbox({
      home,
      pool,
      code: `const answer: number = 21 * 2; console.log(JSON.stringify({ ts: true, answer }));`,
      timeoutMs: 10_000,
    });
    const report = {
      nodeVersion: process.version,
      codemodeHome: p.home,
      serversJson: p.serversJson,
      bwrap,
      sandboxCheck: {
        ok: execRes.ok,
        sandboxMode: execRes.sandboxMode,
        durationMs: execRes.durationMs,
        stdout: execRes.stdout.trim(),
        stderr: execRes.stderr.trim(),
      },
    };
    console.log(JSON.stringify(report, null, 2));
    if (!execRes.ok) process.exitCode = 1;
    return;
  }

  console.log(
    [
      "Usage: agy-codemode <command>",
      "",
      "Commands:",
      "  sync         Connect to upstream MCP servers and generate servers/**/*.ts",
      "  discover     List discovered Antigravity plugin MCPs and offloading tips",
      "  keep-skills  Preserve a plugin's skills before toggling it off (<plugin> | --prune)",
      "  list         Show configured servers and synced tools",
      "  doctor       Verify Node 22 TS execution, bwrap, and node --permission sandbox",
    ].join("\n")
  );
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
