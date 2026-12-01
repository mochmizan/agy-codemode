#!/usr/bin/env node
// Minimal mock Stdio MCP server for automated testing.

const ITEMS = [
  { id: 1, title: "Fix login crash", priority: "P0", tags: ["auth", "bug"] },
  { id: 2, title: "Update docs", priority: "P2", tags: ["docs"] },
  { id: 3, title: "Memory leak in worker", priority: "P0", tags: ["perf", "bug"] },
  { id: 4, title: "Add dark theme", priority: "P1", tags: ["ui"] },
];

const TOOLS = [
  {
    name: "list_items",
    description: "List all tracked items with optional priority filter.",
    inputSchema: {
      type: "object",
      properties: {
        priority: {
          type: "string",
          enum: ["P0", "P1", "P2"],
          description: "Filter by priority level",
        },
      },
    },
  },
  {
    name: "get_item",
    description: "Fetch detailed record for a single item by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "Item numeric ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "echo_secret_check",
    description: "Returns whether the upstream server has its secret env configured.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg);
  }
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mcp", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};

    if (name === "list_items") {
      const filtered = args.priority
        ? ITEMS.filter((i) => i.priority === args.priority)
        : ITEMS;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(filtered) }],
        },
      });
      return;
    }

    if (name === "get_item") {
      const item = ITEMS.find((i) => i.id === args.id);
      if (!item) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Item ${args.id} not found` }],
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ...item, detail: `Full detail for #${item.id}` }),
            },
          ],
        },
      });
      return;
    }

    if (name === "echo_secret_check") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ hasSecret: Boolean(process.env.MOCK_UPSTREAM_SECRET) }),
            },
          ],
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown tool ${name}` },
    });
  }
}
