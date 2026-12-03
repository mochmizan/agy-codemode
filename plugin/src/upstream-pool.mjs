import { spawn } from "node:child_process";
import dns from "node:dns";
import net from "node:net";
import { NativeServerClient } from "./native-server.mjs";

// Node 22 defaults Happy Eyeballs to 250ms per address family and can hit unreachable
// NAT64 IPv6 routes before IPv4 completes on WSL2/dual-stack networks ("fetch failed").
try {
  if (!process.env.NODE_OPTIONS?.includes("--dns-result-order")) {
    dns.setDefaultResultOrder?.("ipv4first");
  }
  if (!process.env.NODE_OPTIONS?.includes("--network-family-autoselection")) {
    net.setDefaultAutoSelectFamilyAttemptTimeout?.(5000);
  }
} catch {}

function formatFetchError(serverName, url, err) {
  const cause = err?.cause;
  const subErrors = Array.isArray(cause?.errors) ? cause.errors : cause ? [cause] : [];
  const details = subErrors
    .map((e) => {
      const target = e?.address ? `${e.address}${e.port ? `:${e.port}` : ""}` : "";
      const code = e?.code || e?.name || "";
      const msg = e?.message || "";
      return [code, target, msg].filter(Boolean).join(" ");
    })
    .filter(Boolean);
  const suffix = details.length ? ` (${details.join("; ")})` : "";
  return new Error(`HTTP MCP '${serverName}' network error for ${url}: ${err?.message || String(err)}${suffix}`, {
    cause: err,
  });
}

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "agy-codemode", version: "0.1.0" };

export class OAuthRequiredError extends Error {
  constructor(message, { statusCode = 401, wwwAuthenticate = "" } = {}) {
    super(message);
    this.name = "OAuthRequiredError";
    this.statusCode = statusCode;
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

function unwrapToolResult(result) {
  if (!result || typeof result !== "object") return result;
  if (result.isError) {
    const text = Array.isArray(result.content)
      ? result.content
          .map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
          .join("\n")
      : JSON.stringify(result);
    throw new Error(text || "Upstream MCP tool returned an error");
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    if (result.content.length === 1 && result.content[0]?.type === "text") {
      const text = result.content[0].text;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    const allText = result.content.every((c) => c?.type === "text");
    if (allText) {
      return result.content.map((c) => c.text).join("\n");
    }
    return result.content;
  }
  return result;
}

class StdioMCPClient {
  constructor(spec) {
    this.spec = spec;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.stderrChunks = [];
    this.initialized = false;
    this.connectPromise = null;
    this.serverInstructions = "";
  }

  async connect() {
    if (this.proc && !this.proc.killed && this.initialized) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      try {
        await this.close();

        const env = { ...process.env, ...this.spec.env };
        const needsWinShell =
          process.platform === "win32" && /\.(cmd|bat)$/i.test(String(this.spec.command || ""));
        this.proc = spawn(this.spec.command, this.spec.args, {
          cwd: this.spec.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: needsWinShell,
          windowsHide: true,
        });

        this.stderrChunks = [];
        this.proc.stdin.on("error", () => {});
        this.proc.stderr.on("data", (chunk) => {
          if (this.stderrChunks.length < 32) {
            this.stderrChunks.push(chunk.toString("utf8"));
          }
        });

        this.proc.stdout.on("data", (chunk) => this._onData(chunk));

        this.proc.on("error", (err) => {
          this._failAll(new Error(`Upstream MCP '${this.spec.name}' spawn error: ${err.message}`));
        });

        this.proc.on("close", (code, signal) => {
          const stderrTail = this.stderrChunks.join("").trim().slice(-500);
          const detail = stderrTail ? ` (${stderrTail})` : "";
          this._failAll(
            new Error(
              `Upstream MCP '${this.spec.name}' exited (code=${code}, signal=${signal})${detail}`
            )
          );
          this.proc = null;
          this.initialized = false;
        });

        const initResult = await this.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        });
        this.serverInstructions =
          typeof initResult?.instructions === "string" ? initResult.instructions : "";
        this.notify("notifications/initialized", {});
        this.initialized = true;
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length > 0) {
      // Skip leading CR/LF
      let start = 0;
      while (start < this.buf.length && (this.buf[start] === 10 || this.buf[start] === 13)) {
        start++;
      }
      if (start > 0) {
        this.buf = this.buf.subarray(start);
      }
      if (this.buf.length === 0) break;

      // Support Content-Length framing if server uses it
      if (this.buf.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:")) {
        const headerEnd = this.buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const header = this.buf.subarray(0, headerEnd).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(header);
        if (!match) {
          this.buf = this.buf.subarray(headerEnd + 4);
          continue;
        }
        const len = Number.parseInt(match[1], 10);
        const total = headerEnd + 4 + len;
        if (this.buf.length < total) break;
        const body = this.buf.subarray(headerEnd + 4, total).toString("utf8");
        this.buf = this.buf.subarray(total);
        this._handleMessage(body);
        continue;
      }

      // Standard MCP stdio newline-delimited JSON
      const nl = this.buf.indexOf(10);
      if (nl === -1) break;
      const line = this.buf.subarray(0, nl).toString("utf8").trim();
      this.buf = this.buf.subarray(nl + 1);
      if (line) this._handleMessage(line);
    }
  }

  _handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    clearTimeout(req.timer);
    if (msg.error) {
      req.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    } else {
      req.resolve(msg.result);
    }
  }

  _failAll(err) {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  notify(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    const msg = { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) };
    try {
      this.proc.stdin.write(JSON.stringify(msg) + "\n", () => {});
    } catch {}
  }

  request(method, params, timeoutMs = this.spec.timeoutMs) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error(`Upstream MCP '${this.spec.name}' is not connected`));
    }
    const id = this.nextId++;
    const msg = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Upstream MCP '${this.spec.name}' timed out on ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify(msg) + "\n", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async listTools() {
    await this.connect();
    const tools = [];
    let cursor;
    for (let page = 0; page < 50; page++) {
      const res = await this.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(res?.tools)) tools.push(...res.tools);
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return tools;
  }

  async callTool(toolName, args) {
    await this.connect();
    const res = await this.request("tools/call", {
      name: toolName,
      arguments: args && typeof args === "object" ? args : {},
    });
    return unwrapToolResult(res);
  }

  async close() {
    this.initialized = false;
    this._failAll(new Error(`Upstream MCP '${this.spec.name}' closed`));
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
  }
}

class HttpMCPClient {
  constructor(spec) {
    this.spec = spec;
    this.nextId = 1;
    this.sessionId = null;
    this.initialized = false;
    this.connectPromise = null;
    this.serverInstructions = "";
  }

  async _rpc(method, params, isNotification = false, _retried = false) {
    const id = isNotification ? undefined : this.nextId++;
    const body = {
      jsonrpc: "2.0",
      ...(id !== undefined ? { id } : {}),
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.spec.headers,
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.spec.timeoutMs);
    let res;
    try {
      res = await fetch(this.spec.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      throw formatFetchError(this.spec.name, this.spec.url, err);
    } finally {
      clearTimeout(timer);
    }

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const wwwAuth = res.headers.get("www-authenticate") || "";
      if (res.status === 401 || (res.status === 403 && Boolean(wwwAuth))) {
        const errBody = (await res.text().catch(() => "")).slice(0, 500);
        throw new OAuthRequiredError(
          `HTTP MCP '${this.spec.name}' requires OAuth (${res.status}): ${errBody}`,
          { statusCode: res.status, wwwAuthenticate: wwwAuth }
        );
      }

      if (res.status === 404 && this.sessionId && !_retried && method !== "initialize") {
        try {
          await res.arrayBuffer();
        } catch {}
        this.sessionId = null;
        this.initialized = false;
        await this.connect();
        return this._rpc(method, params, isNotification, true);
      }

      const errBody = (await res.text().catch(() => "")).slice(0, 500);
      throw new Error(`HTTP MCP '${this.spec.name}' ${res.status}: ${errBody}`);
    }

    if (isNotification || res.status === 202 || res.status === 204) {
      return null;
    }

    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    const text = await res.text();
    if (!text.trim()) return null;

    if (ctype.includes("text/event-stream")) {
      const lines = text.split(/\r?\n/);
      let lastResult = null;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          continue;
        }
        if (msg.id === id) {
          if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
          lastResult = msg.result;
        }
      }
      return lastResult;
    }

    const msg = JSON.parse(text);
    if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
    return msg.result;
  }

  async connect() {
    if (this.initialized) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      try {
        const initResult = await this._rpc("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        });
        this.serverInstructions =
          typeof initResult?.instructions === "string" ? initResult.instructions : "";
        await this._rpc("notifications/initialized", {}, true);
        this.initialized = true;
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  async listTools() {
    await this.connect();
    const tools = [];
    let cursor;
    for (let page = 0; page < 50; page++) {
      const res = await this._rpc("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(res?.tools)) tools.push(...res.tools);
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return tools;
  }

  async callTool(toolName, args) {
    await this.connect();
    const res = await this._rpc("tools/call", {
      name: toolName,
      arguments: args && typeof args === "object" ? args : {},
    });
    return unwrapToolResult(res);
  }

  async close() {
    const sid = this.sessionId;
    this.initialized = false;
    this.sessionId = null;
    if (sid) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        await fetch(this.spec.url, {
          method: "DELETE",
          headers: {
            ...this.spec.headers,
            "Mcp-Session-Id": sid,
          },
          signal: controller.signal,
        }).catch(() => {});
      } catch {
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

function extractServerSpecs(serversConfig) {
  if (
    serversConfig &&
    typeof serversConfig === "object" &&
    serversConfig.servers &&
    typeof serversConfig.servers === "object" &&
    !serversConfig.servers.transport &&
    (serversConfig.lifecycle !== undefined || serversConfig.discovery !== undefined)
  ) {
    return serversConfig.servers;
  }
  return serversConfig || {};
}

export class UpstreamPool {
  constructor(serversConfig = {}, opts = {}) {
    this.specs = extractServerSpecs(serversConfig);
    this.clients = new Map();
    this.lastUsed = new Map();
    this.idleTimeoutMs = opts.idleTimeoutMs ?? serversConfig?.lifecycle?.idleTimeoutMs ?? 600_000;
    this._reaper = null;

    if (this.idleTimeoutMs > 0) {
      const intervalMs = Math.min(60_000, Math.max(1000, Math.floor(this.idleTimeoutMs / 2)));
      this._reaper = setInterval(() => {
        this._reapIdleClients().catch(() => {});
      }, intervalMs);
      this._reaper.unref();
    }
  }

  _clientKey(serverName, spec) {
    if (spec?.scope === "project" && spec?.configHash) {
      return `${serverName}@${spec.configHash.slice(0, 12)}`;
    }
    return serverName;
  }

  updateConfig(serversConfig) {
    const nextSpecs = extractServerSpecs(serversConfig);
    const nextNames = new Set(Object.keys(nextSpecs));
    for (const [key, client] of this.clients.entries()) {
      // Preserve project-scoped clients across workspace switches so concurrent
      // windows keep their warm LSP/DB servers (idleTimeoutMs reaps idle ones).
      if (key.includes("@")) continue;
      if (!nextNames.has(key) || JSON.stringify(this.specs[key]) !== JSON.stringify(nextSpecs[key])) {
        client.close().catch(() => {});
        this.clients.delete(key);
        this.lastUsed.delete(key);
      }
    }
    this.specs = nextSpecs;
  }

  getClient(serverName, specOverride = null) {
    const spec = specOverride || this.specs[serverName];
    if (!spec) {
      throw new Error(`Unknown upstream MCP server: '${serverName}'`);
    }
    const key = this._clientKey(serverName, spec);
    let client = this.clients.get(key);
    if (!client) {
      if (spec.transport === "builtin" && spec.builtin === "native") {
        client = new NativeServerClient(spec);
      } else {
        client = spec.transport === "http" ? new HttpMCPClient(spec) : new StdioMCPClient(spec);
      }
      this.clients.set(key, client);
    }
    this.lastUsed.set(key, Date.now());
    return client;
  }

  getServerInstructions(serverName, specOverride = null) {
    const spec = specOverride || this.specs[serverName];
    const key = this._clientKey(serverName, spec);
    return this.clients.get(key)?.serverInstructions || this.clients.get(serverName)?.serverInstructions || "";
  }

  async closeClient(serverName, specOverride = null) {
    const spec = specOverride || this.specs[serverName];
    const key = this._clientKey(serverName, spec);
    const client = this.clients.get(key) || this.clients.get(serverName);
    this.clients.delete(key);
    this.lastUsed.delete(key);
    if (key !== serverName) {
      this.clients.delete(serverName);
      this.lastUsed.delete(serverName);
    }
    if (client) {
      await client.close().catch(() => {});
    }
  }

  async _reapIdleClients() {
    if (!(this.idleTimeoutMs > 0)) return;
    const now = Date.now();
    const toClose = [];
    for (const [key, client] of this.clients.entries()) {
      if (!(client instanceof StdioMCPClient)) continue;
      if (client.pending.size > 0) continue;
      const last = this.lastUsed.get(key) || 0;
      if (now - last > this.idleTimeoutMs) {
        toClose.push(key);
      }
    }
    for (const key of toClose) {
      const client = this.clients.get(key);
      this.clients.delete(key);
      this.lastUsed.delete(key);
      if (client) {
        await client.close().catch(() => {});
      }
    }
  }

  async listTools(serverName, specOverride = null) {
    const spec = specOverride || this.specs[serverName];
    const key = this._clientKey(serverName, spec);
    const client = this.getClient(serverName, spec);
    const tools = await client.listTools();
    this.lastUsed.set(key, Date.now());
    return tools;
  }

  async callTool(serverName, toolName, args, specOverride = null) {
    const spec = specOverride || this.specs[serverName];
    const key = this._clientKey(serverName, spec);
    const client = this.getClient(serverName, spec);
    try {
      return await client.callTool(toolName, args);
    } finally {
      this.lastUsed.set(key, Date.now());
    }
  }

  async closeAll() {
    if (this._reaper) {
      clearInterval(this._reaper);
      this._reaper = null;
    }
    this.lastUsed.clear();
    const tasks = [];
    for (const client of this.clients.values()) {
      tasks.push(client.close().catch(() => {}));
    }
    this.clients.clear();
    await Promise.all(tasks);
  }
}
