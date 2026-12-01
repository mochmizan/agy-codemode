#!/usr/bin/env node
/**
 * Antigravity PreInvocation hook for agy-codemode.
 *
 * Prompt-cache safe: returns `{}` (0 tokens injected) on normal turns.
 * Re-injects the compact progressive-disclosure roster ONLY when:
 *   1. A `/compact` CHECKPOINT step was added to the transcript since the last injection
 *   2. The conversation was opened before v0.4.0 (no SessionStart anchor yet)
 *   3. The active workspace's roster changed mid-session (e.g. edited .agents/codemode.json)
 *
 * Also keeps active-session.json's per-workspace conversation/brain mapping fresh
 * when switching between tabs in the same workspace.
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import {
  getCodemodeHome,
  loadServersConfig,
  readActiveSession,
  readConversationState,
  writeActiveSession,
} from "../src/config.mjs";
import { formatRosterText, readCatalog } from "../src/codegen.mjs";
import { hashRoster } from "./session-start.mjs";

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

const CHECKPOINT_TYPE_RE = /"type"\s*:\s*"CHECKPOINT"/;
const STEP_INDEX_RE = /"step_index"\s*:\s*(\d+)/;

/**
 * Fast scan of Antigravity's transcript.jsonl for the latest CHECKPOINT step_index.
 * Returns -1 when no compaction checkpoint exists or transcript is unreadable.
 */
export function findLatestCheckpointStepIndex(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return -1;
  try {
    if (!fs.existsSync(transcriptPath)) return -1;
    const raw = fs.readFileSync(transcriptPath, "utf8");
    if (!raw.includes("CHECKPOINT")) return -1;
    let latest = -1;
    for (const line of raw.split("\n")) {
      if (!CHECKPOINT_TYPE_RE.test(line)) continue;
      const m = STEP_INDEX_RE.exec(line);
      if (m) {
        const idx = Number(m[1]);
        if (Number.isFinite(idx) && idx > latest) latest = idx;
      } else {
        latest = Math.max(latest, 0);
      }
    }
    return latest;
  } catch {
    return -1;
  }
}

export function runPreInvocation(payload = {}, opts = {}) {
  const home = opts.home || getCodemodeHome();
  const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId : "";
  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.filter((w) => typeof w === "string" && w.trim())
    : [];
  const workspaceDir = workspacePaths[0] || "";
  const artifactDirectoryPath =
    typeof payload?.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : "";
  const transcriptPath =
    typeof payload?.transcriptPath === "string" ? payload.transcriptPath : "";

  const prevConv = readConversationState(home, conversationId);
  const latestCheckpoint = findLatestCheckpointStepIndex(transcriptPath);

  const cfg = loadServersConfig(home, {
    workspaceDir,
    useActiveSession: false,
    ...(opts.loadOpts || {}),
  });
  const catalog = readCatalog(home);
  const roster = formatRosterText(catalog, cfg, { workspaceDir });
  const rosterHash = hashRoster(roster);

  // Handle /rewind: if transcript shrank below previous checkpoint, clamp tracker
  let prevCheckpoint =
    typeof prevConv?.lastCheckpointStepIndex === "number"
      ? prevConv.lastCheckpointStepIndex
      : -1;
  if (latestCheckpoint < prevCheckpoint) {
    prevCheckpoint = latestCheckpoint;
  }

  const missingAnchor = !prevConv?.initialized;
  const hasNewCheckpoint = latestCheckpoint > prevCheckpoint;
  const rosterChanged =
    Boolean(prevConv?.initialized) && rosterHash !== (prevConv?.lastRosterHash || "");
  const shouldInject = Boolean(roster) && (missingAnchor || hasNewCheckpoint || rosterChanged);

  // Keep per-workspace active-session pointer fresh when switching tabs/windows,
  // avoiding unnecessary disk writes on steady-state turns.
  const currentWsSession = readActiveSession(home, { workspaceDir });
  const sessionPointerChanged =
    (conversationId && currentWsSession?.conversationId !== conversationId) ||
    (artifactDirectoryPath && currentWsSession?.artifactDirectoryPath !== artifactDirectoryPath);

  if (shouldInject || missingAnchor || hasNewCheckpoint || rosterChanged || sessionPointerChanged) {
    writeActiveSession(home, {
      conversationId,
      workspacePaths,
      artifactDirectoryPath,
      convState: {
        initialized: true,
        lastCheckpointStepIndex: Math.max(prevCheckpoint, latestCheckpoint),
        lastRosterHash: rosterHash,
      },
    });
  }

  if (!shouldInject) {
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
    const out = runPreInvocation(payload);
    process.stdout.write(JSON.stringify(out) + "\n");
  } catch {
    process.stdout.write("{}\n");
  }
}
