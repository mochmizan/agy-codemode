import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureLayout, getCodemodeHome } from "./config.mjs";

const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_IPC_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CALLS = 50;

let cachedBwrapSupport = null;

function getRealNodePaths() {
  const realNode = fs.realpathSync(process.execPath);
  const binDir = path.dirname(realNode);
  const parentDir = path.dirname(binDir);
  const homeDir = os.homedir();
  const bindDir =
    path.basename(binDir) === "bin" &&
    parentDir !== "/" &&
    parentDir !== homeDir &&
    parentDir !== "/usr" &&
    parentDir !== "/usr/local"
      ? parentDir
      : binDir;
  return { realNode, bindDir };
}

export function probeBwrap() {
  if (cachedBwrapSupport !== null) return cachedBwrapSupport;
  if (process.platform !== "linux") {
    cachedBwrapSupport = {
      available: false,
      error: `bubblewrap is Linux-only (current platform: ${process.platform})`,
    };
    return cachedBwrapSupport;
  }
  const { realNode, bindDir } = getRealNodePaths();
  const res = spawnSync(
    "bwrap",
    [
      "--ro-bind", "/usr", "/usr",
      "--ro-bind", "/lib", "/lib",
      "--ro-bind-try", "/lib64", "/lib64",
      "--ro-bind", "/bin", "/bin",
      "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
      "--ro-bind", bindDir, bindDir,
      "--proc", "/proc",
      "--dev", "/dev",
      "--tmpfs", "/tmp",
      "--unshare-net",
      "--die-with-parent",
      "--",
      realNode,
      "-e",
      "process.stdout.write('ok')",
    ],
    { encoding: "utf8", timeout: 5000 }
  );
  cachedBwrapSupport = {
    available: res.status === 0 && res.stdout === "ok",
    error: res.status === 0 ? null : (res.stderr || res.error?.message || `exit ${res.status}`).trim(),
  };
  return cachedBwrapSupport;
}

const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._\-+/=]{16,}/g,
  /\b(sk-[A-Za-z0-9_-]{20,})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function redactSecretsText(text, extraSecrets = []) {
  let out = String(text || "");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix) => {
      if (prefix && match.startsWith("Bearer ")) return `${prefix}[REDACTED]`;
      return "[REDACTED_SECRET]";
    });
  }
  if (Array.isArray(extraSecrets) && extraSecrets.length > 0) {
    const uniqueSecrets = [...new Set(extraSecrets.filter((s) => typeof s === "string" && s.length >= 8))];
    uniqueSecrets.sort((a, b) => b.length - a.length);
    for (const secret of uniqueSecrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  return out;
}

function truncateOutput(buf) {
  if (buf.length <= MAX_OUTPUT_BYTES) return { text: buf.toString("utf8"), truncated: false };
  const head = buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
  return {
    text: `${head}\n...[truncated ${buf.length - MAX_OUTPUT_BYTES} bytes]`,
    truncated: true,
  };
}

function resolveSkillCode(skillsDir, skillName) {
  const cleaned = String(skillName || "").trim().replace(/\.ts$/, "");
  if (!cleaned || !/^[a-zA-Z0-9_-]+$/.test(cleaned)) {
    throw new Error(`Invalid skill name: '${skillName}'`);
  }
  const filePath = path.join(skillsDir, `${cleaned}.ts`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Saved skill not found: ${filePath}`);
  }
  return fs.readFileSync(filePath, "utf8");
}

function startIpcServer(sockPath, token, pool, maxCalls, callLog, serverSpecs = null) {
  return new Promise((resolve, reject) => {
    const connections = new Set();
    const server = net.createServer((conn) => {
      connections.add(conn);
      conn.on("close", () => connections.delete(conn));
      conn.on("error", () => {});
      conn.setEncoding("utf8");
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk;
        if (buf.length > MAX_IPC_LINE_BYTES) {
          conn.destroy();
          return;
        }
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          handleLine(line, conn);
        }
      });
    });

    server.closeForce = () => {
      for (const conn of connections) {
        try {
          conn.destroy();
        } catch {}
      }
      connections.clear();
      return new Promise((done) => {
        const timer = setTimeout(done, 500);
        timer.unref?.();
        try {
          server.close(() => {
            clearTimeout(timer);
            done();
          });
        } catch {
          clearTimeout(timer);
          done();
        }
      });
    };

    async function handleLine(line, conn) {
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        return;
      }
      const id = req?.id;
      const reply = (payload) => {
        if (!conn.destroyed && conn.writable) {
          try {
            conn.write(JSON.stringify({ id, ...payload }) + "\n", () => {});
          } catch {}
        }
      };

      if (req?.token !== token) {
        reply({ ok: false, error: "Unauthorized IPC token" });
        return;
      }
      if (callLog.length >= maxCalls) {
        reply({
          ok: false,
          error: `MCP call budget exceeded (maxCalls=${maxCalls})`,
        });
        return;
      }

      const started = Date.now();
      const entry = {
        server: String(req.server || ""),
        tool: String(req.tool || ""),
        ok: false,
        durationMs: 0,
      };
      callLog.push(entry);

      try {
        const specOverride = serverSpecs?.[entry.server] || null;
        const result = await pool.callTool(entry.server, entry.tool, req.arguments || {}, specOverride);
        entry.ok = true;
        entry.durationMs = Date.now() - started;
        reply({ ok: true, result });
      } catch (err) {
        entry.ok = false;
        entry.durationMs = Date.now() - started;
        entry.error = err.message;
        reply({ ok: false, error: err.message });
      }
    }

    server.on("error", reject);
    server.listen(sockPath, () => {
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(sockPath, 0o600);
        } catch {}
      }
      resolve(server);
    });
  });
}

export async function executeInSandbox({
  home = getCodemodeHome(),
  pool,
  code,
  skill,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxCalls = DEFAULT_MAX_CALLS,
  redactSecrets = true,
  extraSecrets = [],
  serverSpecs = null,
  forceNoBwrap = false,
}) {
  const p = ensureLayout(home);
  const sourceCode = skill ? resolveSkillCode(p.skillsDir, skill) : String(code || "");
  if (!sourceCode.trim()) {
    throw new Error("Either 'code' or 'skill' must be provided and non-empty.");
  }

  const effectiveTimeout = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const effectiveMaxCalls = Math.max(1, Math.min(500, Number(maxCalls) || DEFAULT_MAX_CALLS));

  const isWin = process.platform === "win32";
  const runId = crypto.randomBytes(8).toString("hex");
  const token = crypto.randomBytes(24).toString("hex");
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-cm-${runId}-`));
  const sockPath = isWin ? `\\\\.\\pipe\\agy-cm-${runId}` : path.join(runDir, "ipc.sock");
  const entryHostPath = path.join(runDir, "entry.mts");
  const preloadHostPath = path.join(runDir, "preload.mjs");
  const callLog = [];

  const preloadCode = [
    'import fs from "node:fs";',
    'const nativeIndex = new URL("./servers/native/index.ts", import.meta.url);',
    "if (fs.existsSync(nativeIndex)) {",
    "  const mod = await import(nativeIndex.href);",
    "  for (const [k, v] of Object.entries(mod)) {",
    '    if (typeof v === "function" && !(k in globalThis)) {',
    "      globalThis[k] = v;",
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");

  fs.writeFileSync(preloadHostPath, preloadCode, "utf8");
  fs.writeFileSync(entryHostPath, sourceCode + "\n", "utf8");

  let ipcServer = null;
  const startedAt = Date.now();
  try {
    ipcServer = await startIpcServer(sockPath, token, pool, effectiveMaxCalls, callLog, serverSpecs);

    const bwrapInfo = forceNoBwrap ? { available: false } : probeBwrap();
    const { realNode, bindDir } = getRealNodePaths();

    let cmd;
    let args;
    let cwd;
    let env;
    let sandboxMode;

    const nodeFlags = [
      "--disable-warning=ExperimentalWarning",
      "--permission",
    ];

    if (bwrapInfo.available) {
      sandboxMode = "bwrap+node-permission";
      const pkgJsonHost = path.join(p.home, "package.json");
      const sandboxRoot = "/codemode";
      const sandboxSock = "/codemode/.ipc.sock";
      const sandboxEntry = "/codemode/.entry.mts";
      const sandboxPreload = "/codemode/.preload.mjs";

      cmd = "bwrap";
      args = [
        "--ro-bind", "/usr", "/usr",
        "--ro-bind", "/lib", "/lib",
        "--ro-bind-try", "/lib64", "/lib64",
        "--ro-bind", "/bin", "/bin",
        "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
        "--ro-bind", bindDir, bindDir,
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
        "--dir", sandboxRoot,
        "--ro-bind", pkgJsonHost, `${sandboxRoot}/package.json`,
        "--ro-bind", p.serversDir, `${sandboxRoot}/servers`,
        "--ro-bind", p.runtimeDir, `${sandboxRoot}/runtime`,
        "--ro-bind", p.skillsDir, `${sandboxRoot}/skills`,
        "--bind", p.workspaceDir, `${sandboxRoot}/workspace`,
        "--ro-bind", preloadHostPath, sandboxPreload,
        "--ro-bind", entryHostPath, sandboxEntry,
        "--bind", sockPath, sandboxSock,
        "--chdir", sandboxRoot,
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--new-session",
        "--",
        realNode,
        ...nodeFlags,
        `--allow-fs-read=${sandboxRoot}`,
        `--allow-fs-write=${sandboxRoot}/workspace`,
        `--allow-fs-write=${sandboxSock}`,
        `--import=${sandboxPreload}`,
        sandboxEntry,
      ];
      cwd = runDir;
      env = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        AGY_CODEMODE_SOCK: sandboxSock,
        AGY_CODEMODE_TOKEN: token,
        CODEMODE_WORKSPACE: `${sandboxRoot}/workspace`,
        CODEMODE_SKILLS: `${sandboxRoot}/skills`,
      };
    } else {
      sandboxMode = "node-permission";
      // Canonicalize paths so macOS /var -> /private/var symlinks don't fail Node --permission realpath checks
      const canon = (fp) => {
        try {
          return fs.realpathSync(fp);
        } catch {
          return fp;
        }
      };
      const realRunDir = canon(runDir);
      const realPkgJson = canon(path.join(p.home, "package.json"));
      const realServersDir = canon(p.serversDir);
      const realRuntimeDir = canon(p.runtimeDir);
      const realWorkspaceDir = canon(p.workspaceDir);
      const realSkillsDir = canon(p.skillsDir);
      const realSockPath = isWin ? sockPath : path.join(realRunDir, path.basename(sockPath));
      const realPreloadPath = path.join(realRunDir, path.basename(preloadHostPath));
      const realEntryPath = path.join(realRunDir, path.basename(entryHostPath));
      const realWorkspaceLink = path.join(realRunDir, "workspace");
      const dirLinkType = isWin ? "junction" : "dir";

      // Create a clean working view in realRunDir (copy small package.json to avoid Windows file-symlink privilege requirements)
      fs.copyFileSync(realPkgJson, path.join(realRunDir, "package.json"));
      fs.symlinkSync(realServersDir, path.join(realRunDir, "servers"), dirLinkType);
      fs.symlinkSync(realRuntimeDir, path.join(realRunDir, "runtime"), dirLinkType);
      fs.symlinkSync(realSkillsDir, path.join(realRunDir, "skills"), dirLinkType);
      fs.symlinkSync(realWorkspaceDir, realWorkspaceLink, dirLinkType);

      cmd = realNode;
      args = [
        ...nodeFlags,
        `--allow-fs-read=${realRunDir}`,
        `--allow-fs-read=${realPkgJson}`,
        `--allow-fs-read=${realServersDir}`,
        `--allow-fs-read=${realRuntimeDir}`,
        `--allow-fs-read=${realWorkspaceDir}`,
        `--allow-fs-read=${realSkillsDir}`,
        `--allow-fs-write=${realWorkspaceDir}`,
        `--allow-fs-write=${realWorkspaceLink}`,
        ...(isWin ? [] : [`--allow-fs-write=${realSockPath}`]),
        `--import=${pathToFileURL(realPreloadPath).href}`,
        realEntryPath,
      ];
      cwd = realRunDir;
      env = {
        ...(isWin
          ? { SystemRoot: process.env.SystemRoot || "C:\\Windows" }
          : { PATH: "/usr/local/bin:/usr/bin:/bin" }),
        AGY_CODEMODE_SOCK: realSockPath,
        AGY_CODEMODE_TOKEN: token,
        CODEMODE_WORKSPACE: realWorkspaceDir,
        CODEMODE_SKILLS: realSkillsDir,
      };
    }

    const result = await new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      const cap = MAX_OUTPUT_BYTES + 4096;
      let timedOut = false;

      child.stdout.on("data", (chunk) => {
        if (stdoutLen < cap) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });
      child.stderr.on("data", (chunk) => {
        if (stderrLen < cap) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {}
      }, effectiveTimeout);

      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: -1,
          timedOut: false,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from(`Sandbox spawn failed: ${err.message}`, "utf8"),
        });
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          exitCode: code ?? (timedOut ? 124 : -1),
          signal: signal || null,
          timedOut,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks),
        });
      });
    });

    const outObj = truncateOutput(result.stdout);
    const errObj = truncateOutput(result.stderr);
    const stdoutText = redactSecrets ? redactSecretsText(outObj.text, extraSecrets) : outObj.text;
    const stderrText = redactSecrets ? redactSecretsText(errObj.text, extraSecrets) : errObj.text;

    return {
      ok: result.exitCode === 0 && !result.timedOut,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      sandboxMode,
      durationMs: Date.now() - startedAt,
      mcpCalls: callLog,
      stdout: stdoutText,
      stderr: stderrText,
      truncated: outObj.truncated || errObj.truncated,
    };
  } finally {
    if (ipcServer) {
      await (ipcServer.closeForce ? ipcServer.closeForce() : new Promise((r) => ipcServer.close(() => r())));
    }
    for (const linkName of ["servers", "runtime", "skills", "workspace"]) {
      try {
        fs.unlinkSync(path.join(runDir, linkName));
      } catch {}
    }
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {}
  }
}
