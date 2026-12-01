import fs from "node:fs";
import path from "node:path";
import { ensureLayout, getCodemodeHome, getPaths } from "./config.mjs";
import { readAntigravityMcpCache } from "./discovery.mjs";
import { OAuthRequiredError } from "./upstream-pool.mjs";

const RESERVED_WORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "import", "in", "instanceof", "let", "new", "null", "return",
  "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void",
  "while", "with", "yield", "await", "implements", "interface", "package",
  "private", "protected", "public", "static",
]);

export function sanitizeSlug(name) {
  const cleaned = String(name || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "unnamed";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function toCamelCase(name) {
  const parts = String(name || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  if (parts.length === 0) return "tool";
  let out = parts
    .map((p, i) =>
      i === 0
        ? p.charAt(0).toLowerCase() + p.slice(1)
        : p.charAt(0).toUpperCase() + p.slice(1)
    )
    .join("");
  if (/^[0-9]/.test(out)) out = `_${out}`;
  if (RESERVED_WORDS.has(out)) out = `${out}_`;
  return out;
}

export function toPascalCase(name) {
  const camel = toCamelCase(name).replace(/^_+/, "");
  if (!camel) return "Tool";
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

function escapeJSDoc(text) {
  return String(text || "").replace(/\*\//g, "* /").trim();
}

function formatPropKey(key) {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

export function jsonSchemaToTs(schema, indent = 0, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 6) return "unknown";

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (schema.const !== undefined) {
    return JSON.stringify(schema.const);
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return schema.anyOf.map((s) => jsonSchemaToTs(s, indent, depth + 1)).join(" | ");
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return schema.oneOf.map((s) => jsonSchemaToTs(s, indent, depth + 1)).join(" | ");
  }

  const type = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (type.length > 1) {
    return type
      .map((t) => jsonSchemaToTs({ ...schema, type: t }, indent, depth + 1))
      .join(" | ");
  }
  const t = type[0] || (schema.properties ? "object" : schema.items ? "array" : undefined);

  if (t === "string") return "string";
  if (t === "number" || t === "integer") return "number";
  if (t === "boolean") return "boolean";
  if (t === "null") return "null";
  if (t === "array") {
    const itemType = schema.items ? jsonSchemaToTs(schema.items, indent, depth + 1) : "unknown";
    return itemType.includes("|") ? `Array<${itemType}>` : `${itemType}[]`;
  }
  if (t === "object") {
    const props = schema.properties && typeof schema.properties === "object"
      ? Object.entries(schema.properties)
      : [];
    if (props.length === 0) {
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const valType = jsonSchemaToTs(schema.additionalProperties, indent, depth + 1);
        return `Record<string, ${valType}>`;
      }
      return "Record<string, unknown>";
    }
    const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const pad = "  ".repeat(indent + 1);
    const closePad = "  ".repeat(indent);
    const lines = ["{"];
    for (const [k, propSchema] of props) {
      if (propSchema?.description) {
        lines.push(`${pad}/** ${escapeJSDoc(propSchema.description)} */`);
      }
      const opt = reqSet.has(k) ? "" : "?";
      const propTs = jsonSchemaToTs(propSchema, indent + 1, depth + 1);
      lines.push(`${pad}${formatPropKey(k)}${opt}: ${propTs};`);
    }
    if (schema.additionalProperties === true) {
      lines.push(`${pad}[key: string]: unknown;`);
    }
    lines.push(`${closePad}}`);
    return lines.join("\n");
  }
  return "unknown";
}

function buildCompactSignature(fnName, inputSchema) {
  const props = inputSchema?.properties && typeof inputSchema.properties === "object"
    ? Object.entries(inputSchema.properties)
    : [];
  if (props.length === 0) return `${fnName}(): Promise<unknown>`;
  const reqSet = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const parts = props.map(([k, v]) => {
    const opt = reqSet.has(k) ? "" : "?";
    const t = Array.isArray(v?.enum)
      ? v.enum.map((e) => JSON.stringify(e)).join("|")
      : Array.isArray(v?.type)
        ? v.type.join("|")
        : v?.type || "unknown";
    return `${k}${opt}: ${t}`;
  });
  return `${fnName}(input: { ${parts.join(", ")} }): Promise<unknown>`;
}

export function renderToolModule(serverName, tool, fnName) {
  const ifaceName = `${toPascalCase(fnName)}Input`;
  const inputSchema = tool.inputSchema || { type: "object", properties: {} };
  const hasProps =
    inputSchema?.properties &&
    typeof inputSchema.properties === "object" &&
    Object.keys(inputSchema.properties).length > 0;
  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : [];
  const allOptional = required.length === 0;

  const lines = [
    `// Auto-generated by agy-codemode from MCP server "${serverName}" (tool "${tool.name}").`,
    `import { callMCPTool } from "../../runtime/client.ts";`,
    "",
  ];

  if (hasProps) {
    const body = jsonSchemaToTs(inputSchema, 0, 0);
    lines.push(`export interface ${ifaceName} ${body}`);
  } else {
    lines.push(`export type ${ifaceName} = Record<string, unknown>;`);
  }

  lines.push("");
  if (tool.description) {
    lines.push(`/** ${escapeJSDoc(tool.description)} */`);
  }
  const paramDecl = allOptional
    ? `input: ${ifaceName} = {}`
    : `input: ${ifaceName}`;
  lines.push(
    `export async function ${fnName}(${paramDecl}): Promise<unknown> {`,
    `  return callMCPTool(${JSON.stringify(serverName)}, ${JSON.stringify(tool.name)}, input as Record<string, unknown>);`,
    `}`,
    ""
  );

  return lines.join("\n");
}

function writeIfChanged(filePath, content) {
  if (fs.existsSync(filePath)) {
    const prev = fs.readFileSync(filePath, "utf8");
    if (prev === content) return false;
  }
  fs.writeFileSync(filePath, content, "utf8");
  return true;
}

export function allocateSlugs(serverNames) {
  const map = new Map();
  const used = new Set();
  for (const name of [...serverNames].sort()) {
    const base = sanitizeSlug(name);
    let slug = base;
    let suffix = 2;
    while (used.has(slug)) {
      slug = `${base}_${suffix++}`;
    }
    used.add(slug);
    map.set(name, slug);
  }
  return map;
}

export function isAppOnlyTool(tool) {
  const ui = tool?._meta?.ui;
  if (!ui || typeof ui !== "object") return false;
  if (ui.resourceUri) return true;
  if (
    Array.isArray(ui.visibility) &&
    ui.visibility.includes("app") &&
    !ui.visibility.includes("model")
  ) {
    return true;
  }
  return false;
}

export function generateServerStubs(home, serverName, tools, { slug, instructions } = {}) {
  const p = ensureLayout(home);
  const serverSlug = slug || sanitizeSlug(serverName);
  const serverDir = path.join(p.serversDir, serverSlug);
  fs.mkdirSync(serverDir, { recursive: true });

  const usedNames = new Set();
  const expectedFiles = new Set(["index.ts"]);
  const entries = [];

  const sortedTools = [...tools].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  for (const tool of sortedTools) {
    let fnName = toCamelCase(tool.name);
    let suffix = 2;
    while (usedNames.has(fnName)) {
      fnName = `${toCamelCase(tool.name)}_${suffix++}`;
    }
    usedNames.add(fnName);

    const fileName = `${fnName}.ts`;
    expectedFiles.add(fileName);
    const filePath = path.join(serverDir, fileName);
    const content = renderToolModule(serverName, tool, fnName);
    writeIfChanged(filePath, content);

    const propsObj =
      tool.inputSchema?.properties && typeof tool.inputSchema.properties === "object"
        ? tool.inputSchema.properties
        : {};
    const paramNames = Object.keys(propsObj);
    const paramDescs = paramNames
      .map((k) => String(propsObj[k]?.description || "").trim())
      .filter(Boolean);

    entries.push({
      server: serverName,
      serverSlug,
      toolName: tool.name,
      fnName,
      description: String(tool.description || "").trim(),
      signature: buildCompactSignature(fnName, tool.inputSchema),
      params: paramNames,
      paramDescs,
      importPath: `./servers/${serverSlug}/${fileName}`,
      filePath,
    });
  }

  // Barrel export for server
  const barrelLines = [
    `// Auto-generated barrel for MCP server "${serverName}".`,
  ];
  const cleanInst = escapeJSDoc(instructions);
  if (cleanInst) {
    barrelLines.push(
      "/**",
      " * Server instructions:",
      ...cleanInst.split(/\r?\n/).map((line) => ` * ${line}`),
      " */"
    );
  }
  barrelLines.push(
    ...entries.map((e) => `export { ${e.fnName} } from "./${e.fnName}.ts";`),
    ""
  );
  writeIfChanged(path.join(serverDir, "index.ts"), barrelLines.join("\n"));

  // Prune stale .ts files
  for (const f of fs.readdirSync(serverDir)) {
    if (f.endsWith(".ts") && !expectedFiles.has(f)) {
      fs.unlinkSync(path.join(serverDir, f));
    }
  }

  return entries;
}

const ROSTER_START = "<!-- CODEMODE_ROSTER:START -->";
const ROSTER_END = "<!-- CODEMODE_ROSTER:END -->";

/**
 * Builds a concise, prompt-injection-safe 1-line summary for a server:
 * 1. Explicit `description` (from servers.json, .agents/codemode.json, or plugin.json)
 * 2. Auto-synthesized sample of its tool names (never raw upstream `instructions`)
 */
export function synthesizeServerSummary(info, serverTools = [], maxChars = 110) {
  const explicit = String(info?.description || "")
    .replace(/\s+/g, " ")
    .trim();
  if (explicit) {
    return explicit.length > maxChars ? `${explicit.slice(0, maxChars - 3)}...` : explicit;
  }

  const names = (serverTools || [])
    .map((t) => t?.toolName || t?.name || "")
    .filter(Boolean);
  if (names.length > 0) {
    const sample = names.slice(0, 6).join(", ");
    const suffix = names.length > 6 ? ", ..." : "";
    const text = `tools: ${sample}${suffix}`;
    return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
  }

  return "";
}

/**
 * Formats a compact progressive-disclosure roster for SessionStart injection.
 * Lists active offloaded & project-scoped MCP servers (no schemas, no instructions walls).
 * Returns "" if no offloaded/project MCPs are active.
 */
export function formatRosterText(catalog, cfg = null, { workspaceDir = "", maxServers = 15 } = {}) {
  const serverMeta = catalog?.serverMeta || {};
  const cfgServers = cfg?.servers || {};
  const toolsByServer = new Map();
  for (const t of catalog?.tools || []) {
    if (!toolsByServer.has(t.server)) toolsByServer.set(t.server, []);
    toolsByServer.get(t.server).push(t);
  }

  const activeNames = cfg
    ? Object.keys(cfgServers).filter((n) => n !== "native")
    : Object.keys(serverMeta).filter((n) => n !== "native");

  const entries = [];
  for (const name of activeNames.sort((a, b) => a.localeCompare(b))) {
    const spec = cfgServers[name];
    const info = serverMeta[name];
    const enabledInIde = Boolean(spec?.enabledInIde ?? info?.enabledInIde);
    if (enabledInIde) continue;
    if (info && info.status && info.status !== "ok" && !spec) continue;

    const synced = Boolean(info && info.status === "ok");
    const count = synced && Number.isFinite(info.toolCount) ? info.toolCount : null;
    const scopeTag = spec?.scope === "project" ? ", project" : "";
    const syncTag = synced ? "" : ", not synced yet";
    const metaLabel =
      count !== null
        ? `${count} ${count === 1 ? "tool" : "tools"}${scopeTag}`
        : `lazy${scopeTag}${syncTag}`;

    const summary = synthesizeServerSummary(
      { description: spec?.description || info?.description || "" },
      toolsByServer.get(name) || []
    );

    entries.push(summary ? `- \`${name}\` (${metaLabel}): ${summary}` : `- \`${name}\` (${metaLabel})`);
  }

  const untrusted = Array.isArray(cfg?.untrustedProjectServers) ? cfg.untrustedProjectServers : [];
  if (entries.length === 0 && untrusted.length === 0) return "";

  const header = workspaceDir
    ? `[agy-codemode] Workspace: ${workspaceDir}\nAvailable offloaded MCPs (use \`codemode_search\` to load signatures):`
    : `[agy-codemode] Available offloaded MCPs (use \`codemode_search\` to load signatures):`;

  const shown = entries.slice(0, maxServers);
  const lines = [header, ...shown];
  if (entries.length > shown.length) {
    lines.push(`- ... and ${entries.length - shown.length} more (search with \`codemode_search\`)`);
  }
  if (untrusted.length > 0) {
    lines.push(
      `Note: Project \`.agents/codemode.json\` defines untrusted MCPs (${untrusted.join(", ")}) — skipped. Add this workspace to \`trustedWorkspaces\` in \`~/.gemini/codemode/servers.json\` to enable.`
    );
  }
  return lines.join("\n");
}

export function updateRosterFile(rosterPath, catalog) {
  if (!rosterPath || !fs.existsSync(rosterPath)) return false;
  const content = fs.readFileSync(rosterPath, "utf8");
  const startIdx = content.indexOf(ROSTER_START);
  const endIdx = content.indexOf(ROSTER_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return false;

  const serverMeta = catalog?.serverMeta || {};
  const toolsByServer = new Map();
  for (const t of catalog?.tools || []) {
    if (!toolsByServer.has(t.server)) toolsByServer.set(t.server, []);
    toolsByServer.get(t.server).push(t);
  }
  const offloaded = Object.entries(serverMeta)
    .filter(([name, info]) => info?.status === "ok" && name !== "native" && !info?.enabledInIde)
    .sort(([a], [b]) => a.localeCompare(b));

  let innerBlock = "\n";
  if (offloaded.length > 0) {
    const lines = ["**Offloaded / custom MCPs (use `codemode_search`):**"];
    let totalChars = lines[0].length + 1;
    let shown = 0;

    for (const [name, info] of offloaded) {
      if (lines.length >= 29) break;
      const desc = synthesizeServerSummary(info, toolsByServer.get(name) || [], 100);
      const count = Number.isFinite(info.toolCount) ? info.toolCount : 0;
      const line = desc
        ? `- \`${name}\` (${count} tools): ${desc}`
        : `- \`${name}\` (${count} tools)`;
      if (totalChars + line.length + 1 > 2450) break;
      lines.push(line);
      totalChars += line.length + 1;
      shown++;
    }

    if (shown < offloaded.length) {
      lines.push(`- ... and ${offloaded.length - shown} more (search with \`codemode_search\`)`);
    }
    innerBlock = `\n${lines.join("\n")}\n`;
  }

  const nextContent =
    content.slice(0, startIdx + ROSTER_START.length) +
    innerBlock +
    content.slice(endIdx);
  return writeIfChanged(rosterPath, nextContent);
}

const catalogCache = new Map();

export async function syncCatalog(home, pool, opts = {}) {
  const {
    force = false,
    config = null,
    concurrency = 4,
    rosterPath = null,
  } = opts;

  const p = ensureLayout(home);
  const prevCatalog = readCatalog(home);
  const prevServerMeta = prevCatalog.serverMeta || {};
  const prevToolsByServer = new Map();
  for (const t of prevCatalog.tools || []) {
    if (!prevToolsByServer.has(t.server)) prevToolsByServer.set(t.server, []);
    prevToolsByServer.get(t.server).push(t);
  }

  const serverNames =
    typeof pool.listServerNames === "function"
      ? pool.listServerNames()
      : Object.keys(pool.specs || {}).sort();
  const slugMap = allocateSlugs(serverNames);
  const activeSlugs = new Set(slugMap.values());

  const perServerResults = new Map();
  const dirtyServers = [];

  for (const serverName of serverNames) {
    const slug = slugMap.get(serverName);
    const spec = config?.servers?.[serverName] || pool.specs?.[serverName] || null;
    const configHash = spec?.configHash || null;
    const metaInfo = spec?._meta || {};
    const transport = spec?.transport || (spec?.url ? "http" : "stdio");
    const enabledInIde = Boolean(metaInfo.enabledInIde);
    const description = String(metaInfo.pluginDescription || spec?.description || "").trim();
    const skills = Array.isArray(metaInfo.skills) ? metaInfo.skills : [];
    const prev = prevServerMeta[serverName];

    const hasStubsOnDisk =
      prev?.status !== "ok" || fs.existsSync(path.join(p.serversDir, slug, "index.ts"));

    if (
      !force &&
      configHash &&
      prev?.configHash === configHash &&
      prev?.status &&
      prev?.slug === slug &&
      hasStubsOnDisk
    ) {
      const reusedEntries = prevToolsByServer.get(serverName) || [];
      perServerResults.set(serverName, {
        entries: reusedEntries,
        error: prev.status === "error" && prev.error ? { server: serverName, error: prev.error } : null,
        meta: {
          ...prev,
          enabledInIde,
          description: description || prev.description || "",
          skills: skills.length > 0 ? skills : (prev.skills || []),
        },
      });
      continue;
    }

    if (enabledInIde && metaInfo.mcpCacheDir) {
      const cache = readAntigravityMcpCache(metaInfo.mcpCacheDir);
      if (cache && !cache.empty) {
        const rawTools = Array.isArray(cache.tools) ? cache.tools : [];
        const filteredTools = rawTools.filter((t) => !isAppOnlyTool(t));
        const instructions = String(cache.instructions || "").trim();
        let entries = [];
        if (filteredTools.length > 0) {
          entries = generateServerStubs(home, serverName, filteredTools, { slug, instructions });
        } else {
          fs.rmSync(path.join(p.serversDir, slug), { recursive: true, force: true });
        }
        perServerResults.set(serverName, {
          entries,
          error: null,
          meta: {
            slug,
            transport,
            status: entries.length > 0 ? "ok" : "mcp-app-ui",
            configHash,
            instructions,
            description,
            enabledInIde,
            skills,
            toolCount: entries.length,
            source: "agy-cache",
          },
        });
        continue;
      }
      if (cache?.empty) {
        fs.rmSync(path.join(p.serversDir, slug), { recursive: true, force: true });
        perServerResults.set(serverName, {
          entries: [],
          error: null,
          meta: {
            slug,
            transport,
            status: "mcp-app-ui",
            configHash,
            instructions: String(cache.instructions || "").trim(),
            description,
            enabledInIde,
            skills,
            toolCount: 0,
            source: "agy-cache",
          },
        });
        continue;
      }
    }

    dirtyServers.push({
      serverName,
      slug,
      spec,
      configHash,
      transport,
      enabledInIde,
      description,
      skills,
    });
  }

  if (dirtyServers.length > 0) {
    const maxWorkers = Math.max(
      1,
      Math.min(dirtyServers.length, Number.isFinite(concurrency) ? Math.floor(concurrency) : 4)
    );
    let nextIndex = 0;

    async function probeServer(item) {
      const { serverName, slug, configHash, transport, enabledInIde, description, skills } = item;
      try {
        const rawTools = (await pool.listTools(serverName)) || [];
        const instructions =
          typeof pool.getServerInstructions === "function"
            ? String(pool.getServerInstructions(serverName) || "").trim()
            : "";
        const filteredTools = rawTools.filter((t) => !isAppOnlyTool(t));

        if (rawTools.length > 0 && filteredTools.length === 0) {
          fs.rmSync(path.join(p.serversDir, slug), { recursive: true, force: true });
          perServerResults.set(serverName, {
            entries: [],
            error: null,
            meta: {
              slug,
              transport,
              status: "mcp-app-ui",
              configHash,
              instructions,
              description,
              enabledInIde,
              skills,
              toolCount: 0,
              source: "live",
            },
          });
        } else {
          const entries = generateServerStubs(home, serverName, filteredTools, { slug, instructions });
          perServerResults.set(serverName, {
            entries,
            error: null,
            meta: {
              slug,
              transport,
              status: "ok",
              configHash,
              instructions,
              description,
              enabledInIde,
              skills,
              toolCount: entries.length,
              source: "live",
            },
          });
        }
      } catch (err) {
        const msg = err?.message || String(err);
        const isOAuth =
          err instanceof OAuthRequiredError ||
          err?.name === "OAuthRequiredError" ||
          (transport === "http" && /401|oauth|unauthorized/i.test(msg));

        if (isOAuth) {
          perServerResults.set(serverName, {
            entries: [],
            error: null,
            meta: {
              slug,
              transport,
              status: "oauth-keep-native",
              configHash,
              instructions: "",
              description,
              enabledInIde,
              skills,
              toolCount: 0,
              source: "live",
              note: msg,
            },
          });
        } else {
          perServerResults.set(serverName, {
            entries: [],
            error: { server: serverName, error: msg },
            meta: {
              slug,
              transport,
              status: "error",
              configHash,
              instructions: "",
              description,
              enabledInIde,
              skills,
              toolCount: 0,
              source: "live",
              error: msg,
            },
          });
        }
      } finally {
        if (transport === "stdio" && typeof pool.closeClient === "function") {
          try {
            await pool.closeClient(serverName);
          } catch {}
        }
      }
    }

    async function worker() {
      while (nextIndex < dirtyServers.length) {
        const item = dirtyServers[nextIndex++];
        await probeServer(item);
      }
    }

    await Promise.all(Array.from({ length: maxWorkers }, () => worker()));
  }

  const catalog = [];
  const errors = [];
  const serverMeta = {};

  for (const serverName of serverNames) {
    const res = perServerResults.get(serverName);
    if (!res) continue;
    catalog.push(...res.entries);
    if (res.error) errors.push(res.error);
    serverMeta[serverName] = res.meta;
  }

  // Remove directories of servers no longer configured
  for (const entry of fs.readdirSync(p.serversDir, { withFileTypes: true })) {
    if (entry.isDirectory() && !activeSlugs.has(entry.name)) {
      fs.rmSync(path.join(p.serversDir, entry.name), { recursive: true, force: true });
    }
  }

  // Top-level servers/index.ts
  const rootLines = [
    "// Auto-generated index of synced MCP servers.",
    ...Array.from(activeSlugs)
      .sort()
      .filter((slug) => fs.existsSync(path.join(p.serversDir, slug, "index.ts")))
      .map((slug) => {
        const exportIdent = slug.replace(/[^a-zA-Z0-9_$]/g, "_");
        return `export * as ${exportIdent} from "./${slug}/index.ts";`;
      }),
    "",
  ];
  writeIfChanged(path.join(p.serversDir, "index.ts"), rootLines.join("\n"));

  const meta = {
    syncedAt: new Date().toISOString(),
    fingerprint: config?.fingerprint || null,
    servers: serverNames,
    toolCount: catalog.length,
    errors,
    discoveredRecords: config?.discoveredRecords || [],
    serverMeta,
    tools: catalog,
  };
  writeIfChanged(p.catalogJson, JSON.stringify(meta, null, 2) + "\n");
  catalogCache.delete(p.catalogJson);

  if (rosterPath) {
    updateRosterFile(rosterPath, meta);
  }
  return meta;
}

export function readCatalog(home = getCodemodeHome()) {
  const p = getPaths(home);
  if (!fs.existsSync(p.catalogJson)) {
    catalogCache.delete(p.catalogJson);
    return {
      syncedAt: null,
      fingerprint: null,
      servers: [],
      toolCount: 0,
      errors: [],
      discoveredRecords: [],
      serverMeta: {},
      tools: [],
    };
  }
  try {
    const stat = fs.statSync(p.catalogJson);
    const cached = catalogCache.get(p.catalogJson);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    const data = JSON.parse(fs.readFileSync(p.catalogJson, "utf8"));
    catalogCache.set(p.catalogJson, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    if (catalogCache.size > 16) {
      const oldestKey = catalogCache.keys().next().value;
      catalogCache.delete(oldestKey);
    }
    return data;
  } catch {
    return {
      syncedAt: null,
      fingerprint: null,
      servers: [],
      toolCount: 0,
      errors: [],
      discoveredRecords: [],
      serverMeta: {},
      tools: [],
    };
  }
}

function tokenizeSearchText(text) {
  return String(text || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function searchCatalog(home, { query = "", server = "", detail = "summary", limit = 25 } = {}) {
  const catalog = readCatalog(home);
  const rawQuery = String(query || "").trim();
  const qTokens = Array.from(new Set(tokenizeSearchText(rawQuery)));
  const rawQTokens = Array.from(
    new Set(rawQuery.toLowerCase().split(/\s+/).filter(Boolean))
  );
  const serverFilter = String(server || "").trim().toLowerCase();

  const serverMeta = catalog.serverMeta || {};
  const serverNames = catalog.servers || Object.keys(serverMeta);
  const serverOverview = serverNames.map((name) => {
    const m = serverMeta[name] || {};
    const toolCount = Number.isFinite(m.toolCount)
      ? m.toolCount
      : (catalog.tools || []).filter((t) => t.server === name).length;
    return {
      server: name,
      status: m.status || "ok",
      toolCount,
      enabledInIde: Boolean(m.enabledInIde),
      description: m.description || "",
      ...(m.instructions ? { instructions: m.instructions } : {}),
      ...(Array.isArray(m.skills) && m.skills.length > 0 ? { skills: m.skills } : {}),
      ...(m.note ? { note: m.note } : {}),
      ...(m.error ? { error: m.error } : {}),
    };
  });

  const matchedServerOverview = serverFilter
    ? serverOverview.find(
        (s) =>
          s.server.toLowerCase() === serverFilter ||
          String(serverMeta[s.server]?.slug || "").toLowerCase() === serverFilter
      )
    : null;

  const candidates = (catalog.tools || []).filter((item) => {
    if (!serverFilter) return true;
    return (
      item.server.toLowerCase() === serverFilter ||
      String(item.serverSlug || "").toLowerCase() === serverFilter
    );
  });

  let scored = [];
  if (qTokens.length === 0 && rawQTokens.length === 0) {
    scored = candidates.map((item) => ({ score: 1, item }));
  } else {
    const searchTerms = qTokens.length > 0 ? qTokens : rawQTokens;
    const docs = candidates.map((item) => {
      const nameTokens = tokenizeSearchText(`${item.toolName} ${item.fnName}`);
      const serverTokens = tokenizeSearchText(item.server);
      const descTokens = tokenizeSearchText(item.description);
      const paramTokens = tokenizeSearchText(
        [...(item.params || []), ...(item.paramDescs || [])].join(" ")
      );
      // Field-weighted token bag (name=3x, server=2x, desc=1x, params=1x)
      const weightedTokens = [
        ...nameTokens,
        ...nameTokens,
        ...nameTokens,
        ...serverTokens,
        ...serverTokens,
        ...descTokens,
        ...paramTokens,
      ];
      const tfMap = new Map();
      for (const tok of weightedTokens) {
        tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
      }
      const haystackLower = [
        item.server,
        item.toolName,
        item.fnName,
        item.description,
        ...(item.params || []),
        ...(item.paramDescs || []),
      ]
        .join(" ")
        .toLowerCase();

      return {
        item,
        tfMap,
        dl: weightedTokens.length || 1,
        toolLower: item.toolName.toLowerCase(),
        fnLower: item.fnName.toLowerCase(),
        serverLower: item.server.toLowerCase(),
        haystackLower,
      };
    });

    const N = docs.length || 1;
    const avgdl = docs.reduce((acc, d) => acc + d.dl, 0) / N || 1;
    const dfMap = new Map();
    for (const term of searchTerms) {
      let df = 0;
      for (const d of docs) {
        if (d.tfMap.has(term) || d.haystackLower.includes(term)) df++;
      }
      dfMap.set(term, df);
    }

    const k1 = 1.2;
    const b = 0.75;
    const rawQueryLower = rawQuery.toLowerCase();

    for (const d of docs) {
      let bm25 = 0;
      let matchedTerms = 0;
      let exactBoost = 0;

      for (const term of searchTerms) {
        const exactTf = d.tfMap.get(term) || 0;
        const substrHit = exactTf === 0 && d.haystackLower.includes(term);
        const tf = exactTf > 0 ? exactTf : substrHit ? 0.5 : 0;
        if (tf > 0) {
          matchedTerms++;
          const df = dfMap.get(term) || 0;
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
          const denom = tf + k1 * (1 - b + b * (d.dl / avgdl));
          bm25 += idf * ((tf * (k1 + 1)) / denom);
          if (d.toolLower.includes(term) || d.fnLower.includes(term)) {
            exactBoost += 1.5;
          } else if (d.serverLower.includes(term)) {
            exactBoost += 0.75;
          }
        }
      }

      if (matchedTerms === 0) continue;

      if (searchTerms.length > 1 && matchedTerms === searchTerms.length) {
        exactBoost += 4;
      } else if (searchTerms.length > 1) {
        exactBoost += (matchedTerms / searchTerms.length) * 1.5;
      }

      if (d.toolLower === rawQueryLower || d.fnLower === rawQueryLower) {
        exactBoost += 10;
      } else if (d.toolLower.includes(rawQueryLower) || d.fnLower.includes(rawQueryLower)) {
        exactBoost += 4;
      }

      scored.push({ score: bm25 + exactBoost, item: d.item });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.toolName.localeCompare(b.item.toolName));
  const capped = scored.slice(0, Math.max(1, Math.min(100, limit))).map(({ item }) => {
    if (detail === "names") {
      return {
        server: item.server,
        tool: item.toolName,
        fn: item.fnName,
        importPath: item.importPath,
      };
    }
    if (detail === "full") {
      let source = "";
      try {
        source = fs.readFileSync(item.filePath, "utf8");
      } catch {}
      return {
        server: item.server,
        tool: item.toolName,
        fn: item.fnName,
        description: item.description,
        importPath: item.importPath,
        filePath: item.filePath,
        source,
      };
    }
    return {
      server: item.server,
      tool: item.toolName,
      fn: item.fnName,
      description: item.description,
      signature: item.signature,
      importPath: item.importPath,
      filePath: item.filePath,
    };
  });

  return {
    syncedAt: catalog.syncedAt,
    query: rawQuery,
    serverFilter: String(server || "").trim(),
    configuredServers: catalog.servers || [],
    totalIndexedTools: catalog.toolCount || 0,
    matchedCount: scored.length,
    returnedCount: capped.length,
    errors: catalog.errors || [],
    serverOverview,
    serverDetails: matchedServerOverview
      ? {
          server: matchedServerOverview.server,
          status: matchedServerOverview.status,
          instructions: matchedServerOverview.instructions || "",
          skills: matchedServerOverview.skills || [],
          description: matchedServerOverview.description || "",
        }
      : null,
    tools: capped,
  };
}
