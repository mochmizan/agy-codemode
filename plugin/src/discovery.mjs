import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const META_PLUGIN_DENYLIST = new Set(["agy-codemode", "agy-prefill", "usage-monitor"]);

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas
 * before `]` or `}` outside JSON string literals.
 */
export function stripJsoncComments(raw) {
  const input = String(raw || "");
  let withoutComments = "";
  let inString = false;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      withoutComments += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") {
        i++;
      }
      if (i < input.length && input[i] === "\n") {
        withoutComments += "\n";
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") withoutComments += "\n";
        i++;
      }
      i += 1;
      continue;
    }

    withoutComments += ch;
  }

  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i];

    if (inString) {
      cleaned += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) {
        j++;
      }
      if (withoutComments[j] === "}" || withoutComments[j] === "]") {
        continue;
      }
    }

    cleaned += ch;
  }

  return cleaned;
}

export function parseJsonc(raw) {
  return JSON.parse(stripJsoncComments(raw));
}

const PLACEHOLDER_RE = /\$\{(PLUGIN_ROOT|PLUGIN_DATA|WORKSPACE|userHome|env:([^:}]+))(?::-([^}]*))?\}/g;

/**
 * Recursively expand `${PLUGIN_ROOT}`, `${PLUGIN_DATA}`, `${WORKSPACE}`,
 * `${userHome}`, and `${env:VAR}` (with optional `:-fallback`) in strings, arrays, and objects.
 */
export function expandPlaceholders(value, ctx = {}) {
  const userHome = ctx.userHome ?? os.homedir();
  const env = ctx.env ?? process.env;

  if (typeof value === "string") {
    return value.replace(PLACEHOLDER_RE, (_match, key, envVar, fallback) => {
      let resolved;
      if (key === "PLUGIN_ROOT") {
        resolved = ctx.pluginRoot;
      } else if (key === "PLUGIN_DATA") {
        resolved = ctx.pluginData;
      } else if (key === "WORKSPACE") {
        resolved = ctx.workspaceDir;
      } else if (key === "userHome") {
        resolved = userHome;
      } else if (envVar) {
        resolved = env?.[envVar];
      }

      if (resolved === undefined || resolved === null || resolved === "") {
        return fallback !== undefined ? fallback : "";
      }
      return String(resolved);
    });
  }

  if (Array.isArray(value)) {
    return value.map((item) => expandPlaceholders(item, ctx));
  }

  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandPlaceholders(v, ctx);
    }
    return out;
  }

  return value;
}

/**
 * Read Antigravity's per-server MCP tool cache directory (`instructions.md` + `*.json`).
 * Returns `null` if the directory does not exist.
 */
export function readAntigravityMcpCache(mcpCacheDir) {
  if (!mcpCacheDir) return null;
  let stat;
  try {
    stat = fs.statSync(mcpCacheDir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;

  const instructionsPath = path.join(mcpCacheDir, "instructions.md");
  let instructions = "";
  try {
    if (fs.existsSync(instructionsPath) && fs.statSync(instructionsPath).isFile()) {
      instructions = fs.readFileSync(instructionsPath, "utf8");
    }
  } catch {}

  const entries = fs.readdirSync(mcpCacheDir).sort();
  const tools = [];
  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const fullPath = path.join(mcpCacheDir, name);
    try {
      if (!fs.statSync(fullPath).isFile()) continue;
      const obj = JSON.parse(fs.readFileSync(fullPath, "utf8"));
      if (!obj || typeof obj !== "object" || typeof obj.name !== "string") continue;
      tools.push({
        name: obj.name,
        description: typeof obj.description === "string" ? obj.description : "",
        inputSchema: obj.inputSchema || obj.parameters || { type: "object", properties: {} },
        ...(obj._meta !== undefined ? { _meta: obj._meta } : {}),
      });
    } catch {
      continue;
    }
  }

  return {
    tools,
    instructions,
    empty: tools.length === 0,
  };
}

function isDir(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isNonEmptyDir(targetPath) {
  if (!isDir(targetPath)) return false;
  try {
    return fs.readdirSync(targetPath).some((entry) => !entry.startsWith("."));
  } catch {
    return false;
  }
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isInsideDir(targetPath, baseDir) {
  const resolvedTarget = safeRealpath(targetPath);
  const resolvedBase = safeRealpath(baseDir);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

function sanitizeSlug(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "server";
}

function parseSkillFrontmatter(raw, fallbackName) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(raw || ""));
  if (!match) {
    return { name: fallbackName, description: "" };
  }
  const yaml = match[1];
  const extractField = (key) => {
    const re = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m");
    const m = re.exec(yaml);
    if (!m) return "";
    let val = m[1].trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val.trim();
  };
  return {
    name: extractField("name") || fallbackName,
    description: extractField("description"),
  };
}

function extractPluginSkills(pluginRoot) {
  const skillsDir = path.join(pluginRoot, "skills");
  if (!isDir(skillsDir)) return [];
  const skills = [];
  let entries = [];
  try {
    entries = fs.readdirSync(skillsDir).sort();
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const subDir = path.join(skillsDir, entry);
    if (!isDir(subDir)) continue;
    const skillMdPath = path.join(subDir, "SKILL.md");
    if (!fs.existsSync(skillMdPath)) continue;
    try {
      const content = fs.readFileSync(skillMdPath, "utf8");
      const meta = parseSkillFrontmatter(content, entry);
      skills.push({
        name: meta.name,
        description: meta.description,
        path: skillMdPath,
      });
    } catch {
      continue;
    }
  }
  return skills;
}

function classifyPluginBucket(pluginRoot) {
  const hasRules = isNonEmptyDir(path.join(pluginRoot, "rules"));
  const hasHooks =
    fs.existsSync(path.join(pluginRoot, "hooks.json")) ||
    fs.existsSync(path.join(pluginRoot, "hooks", "hooks.json")) ||
    isNonEmptyDir(path.join(pluginRoot, "hooks"));
  if (hasRules || hasHooks) return "rules-hooks+mcp";
  if (isNonEmptyDir(path.join(pluginRoot, "skills"))) return "skills+mcp";
  return "pure-mcp";
}

function readPluginJson(pluginRoot) {
  const candidates = [
    path.join(pluginRoot, "plugin.json"),
    path.join(pluginRoot, ".claude-plugin", "plugin.json"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = parseJsonc(fs.readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return {};
}

function allocateServerName(baseSlug, usedNames) {
  if (!usedNames.has(baseSlug)) {
    usedNames.add(baseSlug);
    return baseSlug;
  }
  let idx = 2;
  while (usedNames.has(`${baseSlug}_${idx}`)) {
    idx++;
  }
  const unique = `${baseSlug}_${idx}`;
  usedNames.add(unique);
  return unique;
}

function argPointsIntoRoot(token, pluginRoot, selfRoot) {
  if (typeof token !== "string" || !token.trim()) return false;
  if (!token.includes("/") && !token.includes("\\") && !token.startsWith(".")) return false;
  const candidate = path.isAbsolute(token) ? token : path.resolve(pluginRoot, token);
  return isInsideDir(candidate, selfRoot);
}

/**
 * Discover installed Antigravity plugins and their MCP server configurations.
 * Strictly read-only: never modifies `~/.gemini/config/config.json`.
 */
export function discoverAntigravityPlugins(opts = {}) {
  const homeDir = opts.userHome || os.homedir();
  const env = opts.env || process.env;
  const pluginsDir = opts.pluginsDir
    ? path.resolve(opts.pluginsDir)
    : path.join(homeDir, ".gemini", "config", "plugins");
  const configPath = opts.configPath
    ? path.resolve(opts.configPath)
    : path.join(homeDir, ".gemini", "config", "config.json");
  const mcpCacheDir = opts.mcpCacheDir
    ? path.resolve(opts.mcpCacheDir)
    : path.join(homeDir, ".gemini", "antigravity", "mcp");
  const selfPluginRoot = opts.selfPluginRoot
    ? path.resolve(opts.selfPluginRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const mode = opts.mode || "all";
  const include = Array.isArray(opts.include) ? opts.include.map(String) : [];
  const exclude = Array.isArray(opts.exclude) ? opts.exclude.map(String) : [];
  const scanWorkspace = Boolean(opts.scanWorkspace);
  const workspaceDir = opts.workspaceDir ? path.resolve(opts.workspaceDir) : process.cwd();

  if (mode === "off") {
    const fingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify({ mode: "off" }))
      .digest("hex");
    return { servers: {}, records: [], fingerprint };
  }

  let ideConfig = {};
  let configStatSig = "missing";
  try {
    if (fs.existsSync(configPath)) {
      const st = fs.statSync(configPath);
      configStatSig = `${st.mtimeMs}:${st.size}`;
      ideConfig = parseJsonc(fs.readFileSync(configPath, "utf8")) || {};
    }
  } catch {}

  const realSelfRoot = safeRealpath(selfPluginRoot);
  const includeSet = new Set(include);
  const excludeSet = new Set(exclude);

  const pluginRoots = [];
  const scanRoots = [pluginsDir];
  if (scanWorkspace) {
    const wsPluginsDir = path.join(workspaceDir, ".gemini", "plugins");
    if (isDir(wsPluginsDir) && safeRealpath(wsPluginsDir) !== safeRealpath(pluginsDir)) {
      scanRoots.push(wsPluginsDir);
    }
  }

  for (const scanRoot of scanRoots) {
    if (!isDir(scanRoot)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(scanRoot).sort();
    } catch {
      continue;
    }
    for (const dirName of entries) {
      if (dirName.startsWith(".")) continue;
      const rootDir = path.join(scanRoot, dirName);
      if (!isDir(rootDir)) continue;
      pluginRoots.push({ pluginDir: dirName, rootDir });
    }
  }

  const servers = {};
  const records = [];
  const usedNames = new Set();
  const fpParts = [
    `mode=${mode}`,
    `include=${include.slice().sort().join(",")}`,
    `exclude=${exclude.slice().sort().join(",")}`,
    `scanWorkspace=${scanWorkspace}`,
    `config=${configStatSig}`,
  ];

  for (const { pluginDir, rootDir } of pluginRoots) {
    const realRoot = safeRealpath(rootDir);
    if (isInsideDir(realRoot, realSelfRoot)) {
      fpParts.push(`${pluginDir}:self`);
      continue;
    }

    const pluginJson = readPluginJson(rootDir);
    const pluginName =
      typeof pluginJson.name === "string" && pluginJson.name.trim()
        ? pluginJson.name.trim()
        : pluginDir;

    if (META_PLUGIN_DENYLIST.has(pluginDir) || META_PLUGIN_DENYLIST.has(pluginName)) {
      fpParts.push(`${pluginDir}:denylist`);
      continue;
    }

    const mcpConfigPath = path.join(rootDir, "mcp_config.json");
    if (!fs.existsSync(mcpConfigPath)) {
      fpParts.push(`${pluginDir}:no-mcp`);
      continue;
    }

    let mcpStatSig = "missing";
    let mcpCfg;
    try {
      const st = fs.statSync(mcpConfigPath);
      mcpStatSig = `${st.mtimeMs}:${st.size}`;
      mcpCfg = parseJsonc(fs.readFileSync(mcpConfigPath, "utf8"));
    } catch {
      fpParts.push(`${pluginDir}:invalid-mcp`);
      continue;
    }
    fpParts.push(`${pluginDir}:${mcpStatSig}`);

    const cfgEntry = ideConfig?.plugins?.[pluginDir] ?? ideConfig?.plugins?.[pluginName];
    const enabledInIde =
      typeof cfgEntry === "boolean"
        ? cfgEntry
        : typeof cfgEntry?.enabled === "boolean"
          ? cfgEntry.enabled
          : pluginJson.disabled === true
            ? false
            : true;

    const bucket = classifyPluginBucket(rootDir);
    const skills = extractPluginSkills(rootDir);
    const mcpServers =
      mcpCfg?.mcpServers && typeof mcpCfg.mcpServers === "object" ? mcpCfg.mcpServers : {};
    const serverEntries = Object.entries(mcpServers).filter(
      ([, srv]) => srv && typeof srv === "object"
    );

    const pluginData = path.join(homeDir, ".gemini", "config", "plugin-data", pluginDir);
    const expandCtx = {
      pluginRoot: realRoot,
      pluginData,
      userHome: homeDir,
      env,
    };

    for (const [serverKey, rawSrv] of serverEntries) {
      const baseSlug =
        serverEntries.length === 1 ||
        serverKey === pluginName ||
        sanitizeSlug(serverKey) === sanitizeSlug(pluginName)
          ? sanitizeSlug(pluginName)
          : `${sanitizeSlug(pluginName)}__${sanitizeSlug(serverKey)}`;

      const isExcludedByUser =
        excludeSet.has(pluginDir) ||
        excludeSet.has(pluginName) ||
        excludeSet.has(serverKey) ||
        excludeSet.has(baseSlug);

      if (isExcludedByUser) {
        records.push({
          pluginDir,
          pluginName,
          serverKey,
          serverName: baseSlug,
          enabledInIde,
          bucket,
          status: "excluded",
          skills,
        });
        continue;
      }

      const isIncludedByUser =
        includeSet.has(pluginDir) ||
        includeSet.has(pluginName) ||
        includeSet.has(serverKey) ||
        includeSet.has(baseSlug);

      if (mode === "disabled-plugins" && enabledInIde === true && !isIncludedByUser) {
        records.push({
          pluginDir,
          pluginName,
          serverKey,
          serverName: baseSlug,
          enabledInIde,
          bucket,
          status: "skipped-ide-owned",
          skills,
        });
        continue;
      }

      if (rawSrv.enabled === false || rawSrv.disabled === true) {
        records.push({
          pluginDir,
          pluginName,
          serverKey,
          serverName: baseSlug,
          enabledInIde,
          bucket,
          status: "disabled",
          skills,
        });
        continue;
      }

      const command =
        typeof rawSrv.command === "string"
          ? expandPlaceholders(rawSrv.command, expandCtx).trim()
          : "";
      const args = Array.isArray(rawSrv.args)
        ? expandPlaceholders(rawSrv.args.map(String), expandCtx)
        : [];
      const srvEnv =
        rawSrv.env && typeof rawSrv.env === "object"
          ? expandPlaceholders({ ...rawSrv.env }, expandCtx)
          : {};
      const cwd =
        typeof rawSrv.cwd === "string" ? expandPlaceholders(rawSrv.cwd, expandCtx) : undefined;
      const rawUrl = rawSrv.url || rawSrv.serverUrl;
      const url =
        typeof rawUrl === "string" ? expandPlaceholders(rawUrl, expandCtx).trim() : "";
      const headers =
        rawSrv.headers && typeof rawSrv.headers === "object"
          ? expandPlaceholders({ ...rawSrv.headers }, expandCtx)
          : {};
      const timeoutMs = Number.isFinite(rawSrv.timeoutMs) ? rawSrv.timeoutMs : 30000;

      if (
        command &&
        (argPointsIntoRoot(command, realRoot, realSelfRoot) ||
          args.some((arg) => argPointsIntoRoot(arg, realRoot, realSelfRoot)))
      ) {
        records.push({
          pluginDir,
          pluginName,
          serverKey,
          serverName: baseSlug,
          enabledInIde,
          bucket,
          status: "excluded-self",
          skills,
        });
        continue;
      }

      if (!command && !url) {
        continue;
      }

      const serverName = allocateServerName(baseSlug, usedNames);
      const meta = {
        source: "plugin",
        pluginDir,
        pluginName,
        enabledInIde,
        bucket,
        pluginDescription: typeof pluginJson.description === "string" ? pluginJson.description : "",
        mcpCacheDir: path.join(mcpCacheDir, `${pluginDir}_${serverKey}`),
        skills,
      };

      if (command) {
        servers[serverName] = {
          name: serverName,
          transport: "stdio",
          command,
          args,
          env: srvEnv,
          cwd,
          timeoutMs,
          _meta: meta,
        };
      } else {
        servers[serverName] = {
          name: serverName,
          transport: "http",
          url,
          headers,
          timeoutMs,
          _meta: meta,
        };
      }

      records.push({
        pluginDir,
        pluginName,
        serverKey,
        serverName,
        enabledInIde,
        bucket,
        status: "discovered",
        skills,
      });
    }
  }

  const fingerprint = crypto.createHash("sha256").update(fpParts.join("\n")).digest("hex");
  return { servers, records, fingerprint };
}

function resolveTilde(targetPath, homeDir) {
  const s = String(targetPath || "");
  if (s === "~") return homeDir;
  if (s.startsWith("~/")) return path.join(homeDir, s.slice(2));
  return s;
}

/**
 * Register a plugin's `skills/` directory in `~/.gemini/config/skills.json`
 * so its skills remain active if the plugin is disabled in Antigravity,
 * or prune stale plugin skill entries when `opts.prune === true`.
 */
export function keepPluginSkills(pluginDirOrName, opts = {}) {
  const homeDir = opts.userHome || os.homedir();
  const defaultPluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  const pluginsDir = opts.pluginsDir ? path.resolve(opts.pluginsDir) : defaultPluginsDir;
  const skillsJsonPath = opts.skillsJsonPath
    ? path.resolve(opts.skillsJsonPath)
    : path.join(homeDir, ".gemini", "config", "skills.json");

  let doc = { entries: [] };
  if (fs.existsSync(skillsJsonPath)) {
    const raw = fs.readFileSync(skillsJsonPath, "utf8").trim();
    if (raw) {
      const parsed = parseJsonc(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        doc = parsed;
      }
    }
  }
  if (!Array.isArray(doc.entries)) {
    doc.entries = [];
  }

  const added = [];
  const removed = [];
  const warnings = [];
  let matchedDir = null;
  const resolvedPluginsDir = path.resolve(pluginsDir);

  if (opts.prune === true) {
    const kept = [];
    for (const entry of doc.entries) {
      const rawEntryPath = typeof entry === "string" ? entry : entry?.path;
      if (typeof rawEntryPath !== "string" || !rawEntryPath.trim()) {
        kept.push(entry);
        continue;
      }
      const expanded = path.resolve(resolveTilde(rawEntryPath, homeDir));
      const underPlugins =
        expanded.startsWith(resolvedPluginsDir + path.sep) ||
        expanded.includes(`${path.sep}.gemini${path.sep}config${path.sep}plugins${path.sep}`);
      if (underPlugins && !isDir(expanded)) {
        removed.push(rawEntryPath);
      } else {
        kept.push(entry);
      }
    }
    doc.entries = kept;
  }

  if (pluginDirOrName !== undefined && pluginDirOrName !== null && String(pluginDirOrName).trim()) {
    const target = String(pluginDirOrName).trim();
    if (!isDir(pluginsDir)) {
      throw new Error(`Plugins directory not found: ${pluginsDir}`);
    }

    const dirs = fs.readdirSync(pluginsDir).sort();
    let rootDir = null;
    for (const d of dirs) {
      if (d.startsWith(".")) continue;
      const candidate = path.join(pluginsDir, d);
      if (!isDir(candidate)) continue;
      if (d === target) {
        matchedDir = d;
        rootDir = candidate;
        break;
      }
      const pJson = readPluginJson(candidate);
      if (pJson?.name === target) {
        matchedDir = d;
        rootDir = candidate;
        break;
      }
    }

    if (!matchedDir || !rootDir) {
      throw new Error(`Plugin '${target}' not found in ${pluginsDir}`);
    }

    const skillsDir = path.join(rootDir, "skills");
    if (!isDir(skillsDir)) {
      throw new Error(`Plugin '${matchedDir}' does not have a skills/ directory`);
    }

    const hasRules = isNonEmptyDir(path.join(rootDir, "rules"));
    const hasHooks =
      fs.existsSync(path.join(rootDir, "hooks.json")) ||
      fs.existsSync(path.join(rootDir, "hooks", "hooks.json")) ||
      isNonEmptyDir(path.join(rootDir, "hooks"));
    if (hasRules || hasHooks) {
      warnings.push(
        `Plugin '${matchedDir}' also contains rules/ or hooks; skills.json only preserves skills/ and will not load rules or hooks if the plugin is disabled in Antigravity.`
      );
    }

    const entryPath =
      resolvedPluginsDir === path.resolve(defaultPluginsDir)
        ? `~/.gemini/config/plugins/${matchedDir}/skills`
        : skillsDir;

    const resolvedSkillsDir = path.resolve(skillsDir);
    const alreadyExists = doc.entries.some((entry) => {
      const p = typeof entry === "string" ? entry : entry?.path;
      if (typeof p !== "string") return false;
      return p === entryPath || path.resolve(resolveTilde(p, homeDir)) === resolvedSkillsDir;
    });

    if (!alreadyExists) {
      doc.entries.push({ path: entryPath });
      added.push(entryPath);
    }
  }

  if (added.length > 0 || removed.length > 0) {
    fs.mkdirSync(path.dirname(skillsJsonPath), { recursive: true });
    fs.writeFileSync(skillsJsonPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  }

  return {
    added,
    removed,
    warnings,
    skillsJsonPath,
    pluginDir: matchedDir,
  };
}
