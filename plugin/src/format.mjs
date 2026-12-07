import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getPaths, readActiveSession } from "./config.mjs";

// Antigravity's host MCP output spill cutoff is 10,240 UTF-8 bytes (10 KiB),
// including ~120 bytes of host timestamps. Keeping inline responses <= 9,500
// UTF-8 bytes guarantees agy-codemode never triggers Antigravity's blind spill.
export const DEFAULT_MAX_OUTPUT_BYTES = 6_000;
export const MIN_OUTPUT_BYTES = 500;
export const MAX_OUTPUT_BYTES = 9_500;
const MAX_SPILL_FILES = 20;

// Matches ANSI CSI and OSC escape sequences
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Losslessly removes ANSI color codes and resolves \r progress-bar overwrites.
 */
export function stripTerminalNoise(text) {
  if (!text) return "";
  const noAnsi = String(text).replace(ANSI_RE, "");
  const normalized = noAnsi.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].length > 0) return parts[i];
      }
      return "";
    })
    .join("\n");
}

/**
 * Aggregates mcpCalls into a compact 1-line summary, e.g. "2x read_file, 1x run_command (1 err)".
 */
export function formatCallSummary(mcpCalls) {
  if (!Array.isArray(mcpCalls) || mcpCalls.length === 0) return "";
  const counts = new Map();
  for (const c of mcpCalls) {
    const label = c.server === "native" ? c.tool : `${c.server}.${c.tool}`;
    const entry = counts.get(label) || { total: 0, errors: 0 };
    entry.total += 1;
    if (c.ok === false) entry.errors += 1;
    counts.set(label, entry);
  }
  const parts = [];
  for (const [label, { total, errors }] of counts.entries()) {
    parts.push(errors > 0 ? `${total}x ${label} (${errors} err)` : `${total}x ${label}`);
  }
  return parts.join(", ");
}

/**
 * Resolves the spill log directory: prefers the active conversation's
 * artifact directory (`<artifactDirectoryPath>/scratch/codemode-runs`) so
 * spill logs are automatically deleted when the conversation is deleted,
 * falling back to `<home>/runs`.
 */
export function resolveSpillDir(home, spillDir = null, { workspaceDir = "" } = {}) {
  if (spillDir) return spillDir;
  if (!home) return null;
  try {
    const session = readActiveSession(home, { workspaceDir });
    const artifactDir = session?.artifactDirectoryPath;
    if (artifactDir && fs.existsSync(artifactDir)) {
      return path.join(artifactDir, "scratch", "codemode-runs");
    }
  } catch {}
  return getPaths(home).runsDir;
}

/**
 * Writes full output to the conversation's scratch/codemode-runs dir (or
 * ~/.gemini/codemode/runs fallback) and prunes old logs.
 */
export function spillOutputToFile(home, content, { spillDir = null, workspaceDir = "" } = {}) {
  const targetDir = resolveSpillDir(home, spillDir, { workspaceDir });
  if (!targetDir) return null;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rand = crypto.randomBytes(3).toString("hex");
    const filePath = path.join(targetDir, `${stamp}-${rand}.log`);
    fs.writeFileSync(filePath, content, "utf8");
    pruneSpillFiles(targetDir, MAX_SPILL_FILES);
    return filePath;
  } catch {
    return null;
  }
}

function pruneSpillFiles(runsDir, maxFiles) {
  try {
    const files = fs
      .readdirSync(runsDir)
      .filter((f) => f.endsWith(".log"))
      .sort();
    if (files.length <= maxFiles) return;
    const toDelete = files.slice(0, files.length - maxFiles);
    for (const f of toDelete) {
      try {
        fs.rmSync(path.join(runsDir, f), { force: true });
      } catch {}
    }
  } catch {}
}

function countLines(str) {
  if (!str) return 0;
  let count = 1;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) === 10) count++;
  }
  return count;
}

function utf8BytesOfCodePoint(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * Returns the largest UTF-16 index <= text.length whose prefix fits in maxBytes UTF-8 bytes,
 * never splitting a UTF-16 surrogate pair.
 */
function findHeadEndByBytes(text, maxBytes) {
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    const cpBytes = utf8BytesOfCodePoint(cp);
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i += charLen;
  }
  return i;
}

/**
 * Returns the smallest UTF-16 index >= 0 whose suffix fits in maxBytes UTF-8 bytes,
 * never splitting a UTF-16 surrogate pair.
 */
function findTailStartByBytes(text, maxBytes) {
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    const prevCode = text.charCodeAt(i - 1);
    let charLen = 1;
    let cp = prevCode;
    if (prevCode >= 0xdc00 && prevCode <= 0xdfff && i >= 2) {
      const high = text.charCodeAt(i - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        charLen = 2;
        cp = ((high - 0xd800) << 10) + (prevCode - 0xdc00) + 0x10000;
      }
    }
    const cpBytes = utf8BytesOfCodePoint(cp);
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i -= charLen;
  }
  return i;
}

/**
 * Tail-biased head+tail truncation (~25% head, ~75% tail) bounded strictly in UTF-8 bytes,
 * surrogate-pair safe, with an explicit omission marker.
 */
export function truncateHeadTail(text, maxBytes, spillPath = null) {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { text, truncated: false };
  }

  const totalLines = countLines(text);
  const lineUnit = totalLines === 1 ? "line" : "lines";
  const spillNote = spillPath
    ? ` — full output (${totalLines} ${lineUnit}): ${spillPath}`
    : ` — total ${totalLines} ${lineUnit}`;
  const templateMarker = `\n... [truncated: omitted 000000 lines / 0000000 bytes${spillNote}] ...\n`;
  const availBytes = Math.max(120, maxBytes - Buffer.byteLength(templateMarker, "utf8"));

  const headByteBudget = Math.floor(availBytes * 0.25);
  const tailByteBudget = availBytes - headByteBudget;

  let headEnd = findHeadEndByBytes(text, headByteBudget);
  const headLastNl = text.lastIndexOf("\n", headEnd);
  if (headLastNl > Math.floor(headEnd * 0.6)) {
    headEnd = headLastNl;
  }

  let tailStart = findTailStartByBytes(text, tailByteBudget);
  const tailFirstNl = text.indexOf("\n", tailStart);
  if (tailFirstNl !== -1 && tailFirstNl < tailStart + Math.floor((text.length - tailStart) * 0.25)) {
    tailStart = tailFirstNl + 1;
  }

  if (headEnd >= tailStart) {
    const safeEnd = findHeadEndByBytes(text, maxBytes);
    return { text: text.slice(0, safeEnd), truncated: true };
  }

  const head = text.slice(0, headEnd);
  const omitted = text.slice(headEnd, tailStart);
  const tail = text.slice(tailStart);
  const omittedBytes = Buffer.byteLength(omitted, "utf8");

  let omittedSummary;
  if (totalLines === 1) {
    omittedSummary = `omitted ${omittedBytes} bytes`;
  } else {
    const omittedLines = Math.max(1, totalLines - countLines(head) - countLines(tail));
    omittedSummary = `omitted ${omittedLines} ${omittedLines === 1 ? "line" : "lines"} / ${omittedBytes} bytes`;
  }

  const marker = `\n... [truncated: ${omittedSummary}${spillNote}] ...\n`;
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
  };
}

/**
 * Picks a CommonMark-safe fence strictly longer than any backtick/tilde run in `text`.
 * Prefers ``` (3 bytes), falls back to ~~~ (3 bytes) if text contains ```, and only
 * grows beyond 3 chars if text contains both ``` and ~~~.
 */
function pickFence(text) {
  const longestRun = (str, chCode) => {
    let max = 0;
    let cur = 0;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) === chCode) {
        cur++;
        if (cur > max) max = cur;
      } else {
        cur = 0;
      }
    }
    return max;
  };
  const maxTicks = longestRun(text, 96); // '`'
  if (maxTicks < 3) return "```";
  const maxTildes = longestRun(text, 126); // '~'
  if (maxTildes < 3) return "~~~";
  return maxTicks <= maxTildes
    ? "`".repeat(maxTicks + 1)
    : "~".repeat(maxTildes + 1);
}

/**
 * Formats a header + body as a Markdown inline-code header followed by a fenced
 * code block so Markdown tool-output renderers preserve newlines and alignment,
 * while strictly respecting `limitBytes` UTF-8 bytes.
 */
function formatFencedOutput(header, body, limitBytes, { spillHome = null, spillDir = null, workspaceDir = "" } = {}) {
  const headerLine = `\`${header}\``;
  const wrap = (content, fence) => `${headerLine}\n\n${fence}text\n${content}\n${fence}`;

  const fullFence = pickFence(body);
  const fullRendered = wrap(body, fullFence);
  if (Buffer.byteLength(fullRendered, "utf8") <= limitBytes) {
    return fullRendered;
  }

  const spillPath = spillHome ? spillOutputToFile(spillHome, body, { spillDir, workspaceDir }) : null;
  let fence = "```";
  let truncatedBody = body;
  for (let pass = 0; pass < 3; pass++) {
    const wrapperBytes = Buffer.byteLength(wrap("", fence), "utf8");
    const bodyByteBudget = Math.max(120, limitBytes - wrapperBytes);
    truncatedBody = truncateHeadTail(body, bodyByteBudget, spillPath).text;
    const neededFence = pickFence(truncatedBody);
    if (neededFence === fence && Buffer.byteLength(wrap(truncatedBody, fence), "utf8") <= limitBytes) {
      return wrap(truncatedBody, fence);
    }
    fence = neededFence;
  }

  const finalWrapperBytes = Buffer.byteLength(wrap("", fence), "utf8");
  const finalBudget = Math.max(0, limitBytes - finalWrapperBytes);
  const safeEnd = findHeadEndByBytes(truncatedBody, finalBudget);
  return wrap(truncatedBody.slice(0, safeEnd), fence);
}

/**
 * Formats codemode_execute result as compact Markdown (inline-code status header +
 * fenced text block) guaranteed <= MAX_OUTPUT_BYTES UTF-8 bytes:
 *   `[ok exit=0 116ms bwrap+node-permission | 2x read_file]`
 *
 *   ```text
 *   <raw stdout>
 *   --- stderr ---
 *   <raw stderr (only when non-empty)>
 *   ```
 */
export function formatExecuteResult(result, { home, maxOutputChars, spillDir = null, workspaceDir = "" } = {}) {
  const limitBytes = Number.isFinite(maxOutputChars)
    ? Math.max(MIN_OUTPUT_BYTES, Math.min(MAX_OUTPUT_BYTES, Math.floor(maxOutputChars)))
    : DEFAULT_MAX_OUTPUT_BYTES;

  const status = result.timedOut ? "timeout" : result.ok ? "ok" : "err";
  const callSummary = formatCallSummary(result.mcpCalls);
  const metaParts = [
    status,
    `exit=${result.exitCode ?? -1}`,
    `${result.durationMs ?? 0}ms`,
    result.sandboxMode || "unknown",
  ];
  if (result.truncated) metaParts.push("sandbox-cap");
  const header = callSummary
    ? `[${metaParts.join(" ")} | ${callSummary}]`
    : `[${metaParts.join(" ")}]`;

  const cleanStdout = stripTerminalNoise(result.stdout || "").replace(/\n+$/, "");
  const cleanStderr = stripTerminalNoise(result.stderr || "").replace(/\n+$/, "");

  let body;
  if (cleanStdout && cleanStderr) {
    body = `${cleanStdout}\n--- stderr ---\n${cleanStderr}`;
  } else if (cleanStdout) {
    body = cleanStdout;
  } else if (cleanStderr) {
    body = `--- stderr ---\n${cleanStderr}`;
  } else {
    body = "(no output)";
  }

  return formatFencedOutput(header, body, limitBytes, {
    spillHome: home,
    spillDir,
    workspaceDir,
  });
}

/**
 * Formats codemode_search result as compact Markdown (inline-code header +
 * fenced text block) guaranteed <= MAX_OUTPUT_BYTES UTF-8 bytes.
 */
export function formatSearchResult(result, { detail = "summary", maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES } = {}) {
  const limitBytes = Math.max(MIN_OUTPUT_BYTES, Math.min(MAX_OUTPUT_BYTES, Math.floor(maxOutputBytes)));
  const servers = (result.configuredServers || []).join(", ") || "none";
  const header = `[codemode_search: ${result.returnedCount}/${result.matchedCount} matched (${result.totalIndexedTools} indexed) | servers: ${servers}]`;

  const lines = [];
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    const errText = result.errors.map((e) => `${e.server}: ${e.error}`).join("; ");
    lines.push(`errors: ${errText}`);
  }

  if (
    !result.query &&
    !result.serverFilter &&
    Array.isArray(result.serverOverview) &&
    result.serverOverview.length > 0
  ) {
    const overviewParts = result.serverOverview.map((s) => {
      if (s.status === "ok") {
        const tag = s.enabledInIde ? "native+cached" : "offloaded";
        return `${s.server}(${s.toolCount}t,${tag})`;
      }
      return `${s.server}(${s.status})`;
    });
    lines.push(`overview: ${overviewParts.join(", ")}`);
  }

  if (result.serverFilter && result.serverDetails) {
    const inst = String(result.serverDetails.instructions || "").replace(/\s+/g, " ").trim();
    if (inst) {
      const shortInst = inst.length > 400 ? `${inst.slice(0, 397)}...` : inst;
      lines.push(`Instructions: ${shortInst}`);
    }
    const skills = Array.isArray(result.serverDetails.skills) ? result.serverDetails.skills : [];
    if (skills.length > 0) {
      const skillNames = skills.map((s) => (typeof s === "string" ? s : s.name || s.path || String(s)));
      lines.push(`Skills: ${skillNames.join(", ")}`);
    }
  }

  const tools = result.tools || [];
  if (tools.length === 0) {
    lines.push("(no matching tools)");
  } else if (detail === "names") {
    for (const t of tools) {
      lines.push(`${t.server}/${t.tool} -> import { ${t.fn} } from "${t.importPath}"`);
    }
  } else if (detail === "full") {
    for (const t of tools) {
      lines.push(`=== ${t.server}/${t.tool} (${t.importPath}) ===`);
      lines.push((t.source || "").trimEnd());
    }
  } else {
    for (const t of tools) {
      const desc = (t.description || "").replace(/\s+/g, " ").trim();
      const shortDesc = desc.length > 140 ? `${desc.slice(0, 137)}...` : desc;
      lines.push(`${t.server}/${t.tool} (${t.importPath})`);
      if (t.signature) lines.push(`  sig: ${t.signature}`);
      if (shortDesc) lines.push(`  desc: ${shortDesc}`);
    }
  }

  return formatFencedOutput(header, lines.join("\n"), limitBytes);
}
