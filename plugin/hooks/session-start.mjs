#!/usr/bin/env node
/**
 * Antigravity SessionStart hook for agy-codemode.
 *
 * Pure local I/O (~20ms, zero network, zero upstream MCP spawning):
 * 1. Persists active session metadata (workspacePaths + artifactDirectoryPath +
 *    roster anchor hash) to ~/.gemini/codemode/active-session.json so
 *    codemode_execute spills truncated logs inside the conversation's brain
 *    directory (auto-deleted when the conversation is deleted) and resolves
 *    per-project MCPs cleanly across multiple open windows.
 * 2. Injects a compact 1-line-per-server progressive-disclosure roster for
 *    this workspace via a fixed Step-0 systemMessage (prompt-cache friendly).
 */
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  getCodemodeHome,
  loadServersConfig,
  writeActiveSession,
} from "../src/config.mjs";
import { formatRosterText, readCatalog } from "../src/codegen.mjs";

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function hashRoster(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

export function runSessionStart(payload = {}, opts = {}) {
  const home = opts.home || getCodemodeHome();
  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.filter((w) => typeof w === "string" && w.trim())
    : [];
  const workspaceDir = workspacePaths[0] || "";

  const cfg = loadServersConfig(home, {
    workspaceDir,
    useActiveSession: false,
    ...(opts.loadOpts || {}),
  });
  const catalog = readCatalog(home);
  const roster = formatRosterText(catalog, cfg, { workspaceDir });
  const rosterHash = hashRoster(roster);

  if (payload?.conversationId || workspacePaths.length > 0 || payload?.artifactDirectoryPath) {
    writeActiveSession(home, {
      conversationId: payload.conversationId || "",
      workspacePaths,
      artifactDirectoryPath: payload.artifactDirectoryPath || "",
      convState: {
        initialized: true,
        lastCheckpointStepIndex: -1,
        lastRosterHash: rosterHash,
      },
    });
  }

  if (!roster) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: roster,
        },
      },
    ],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const payload = await readStdinJson();
    const out = runSessionStart(payload);
    process.stdout.write(JSON.stringify(out) + "\n");
  } catch {
    process.stdout.write("{}\n");
  }
}
