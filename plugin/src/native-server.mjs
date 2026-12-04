import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAX_READ_LINES = 800;
const MAX_READ_BYTES = 46080;
export const MAX_TASK_LOG_BYTES = 1024 * 1024; // 1 MiB per stream (512 KiB head + 512 KiB tail)

export const NATIVE_TOOLS = [
  {
    name: "read_file",
    description:
      "Read the contents of a text file from the host filesystem. Each read returns at most 800 lines or 46080 bytes.",
    inputSchema: {
      type: "object",
      properties: {
        Path: {
          type: "string",
          description: "The absolute path of the file to read.",
        },
        StartLine: {
          type: "integer",
          description: "Start line to read (1-based, inclusive). Omit to read from line 1.",
        },
        EndLine: {
          type: "integer",
          description: "End line to read (1-based, inclusive). Omit to read until EOF within limits.",
        },
        ByteOffset: {
          type: "integer",
          description: "Byte offset into the selected line range to continue reading when truncated.",
        },
      },
      required: ["Path"],
    },
  },
  {
    name: "write_file",
    description:
      "Create a new file with the given contents, or append to an existing file when Append is true. Parent directories are created automatically. Fails if the file already exists unless Overwrite or Append is true.",
    inputSchema: {
      type: "object",
      properties: {
        Path: {
          type: "string",
          description: "The absolute path of the file to create or modify.",
        },
        Content: {
          type: "string",
          description: "The full contents to write or append.",
        },
        Overwrite: {
          type: "boolean",
          description: "Whether to overwrite an existing file, replacing its entire contents.",
        },
        Append: {
          type: "boolean",
          description: "Whether to append Content to the end of the file (cannot combine with Overwrite=true).",
        },
      },
      required: ["Path", "Content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Edit an existing file by replacing every exact occurrence of Target with Replacement.",
    inputSchema: {
      type: "object",
      properties: {
        Path: {
          type: "string",
          description: "The absolute path of the file to modify.",
        },
        Target: {
          type: "string",
          description: "The exact string to be replaced, including whitespace.",
        },
        Replacement: {
          type: "string",
          description: "The replacement string. Leave empty to delete Target.",
        },
      },
      required: ["Path", "Target", "Replacement"],
    },
  },
  {
    name: "run_command",
    description:
      "Execute a bash command on the host. Commands that do not finish within WaitMsBeforeAsync continue running in the background and can be inspected or killed via manage_task.",
    inputSchema: {
      type: "object",
      properties: {
        CommandLine: {
          type: "string",
          description: "The exact bash command line string to execute.",
        },
        Cwd: {
          type: "string",
          description: "Optional absolute working directory for the command.",
        },
        WaitMsBeforeAsync: {
          type: "integer",
          description: "Milliseconds to wait before backgrounding (500 to 10000, default 5000).",
        },
        IsDaemon: {
          type: "boolean",
          description: "Set true for long-running background processes that should not be waited on.",
        },
      },
      required: ["CommandLine"],
    },
  },
  {
    name: "manage_task",
    description:
      "Manage background tasks launched by run_command: list running/recent tasks, check status and log output, send_input to stdin, or kill a task.",
    inputSchema: {
      type: "object",
      properties: {
        Action: {
          type: "string",
          enum: ["list", "status", "send_input", "kill"],
          description: "Action to perform on background tasks.",
        },
        TaskId: {
          type: "string",
          description: "Task ID reported by run_command or list (required for status, send_input, kill).",
        },
        Input: {
          type: "string",
          description: "Input string to write to the task's stdin (required for send_input).",
        },
      },
      required: ["Action"],
    },
  },
];

function assertAbsolutePath(filePath, fieldName = "Path") {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error(`${fieldName} is required and must be a non-empty string.`);
  }
  if (!path.isAbsolute(filePath)) {
    throw new Error(`${fieldName} must be an absolute path: '${filePath}'`);
  }
  return filePath;
}

function createLogBuffer(maxBytes = MAX_TASK_LOG_BYTES) {
  const headLimit = Math.floor(maxBytes / 2);
  const tailLimit = maxBytes - headLimit;
  return {
    headLimit,
    tailLimit,
    headChunks: [],
    headBytes: 0,
    tailChunks: [],
    tailBytes: 0,
    totalBytes: 0,
    truncated: false,
  };
}

function appendLog(log, chunk) {
  if (!chunk || chunk.length === 0) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  log.totalBytes += buf.length;

  let offset = 0;
  if (log.headBytes < log.headLimit) {
    const take = Math.min(log.headLimit - log.headBytes, buf.length);
    log.headChunks.push(buf.subarray(0, take));
    log.headBytes += take;
    offset = take;
  }

  if (offset < buf.length) {
    const rem = buf.subarray(offset);
    if (rem.length >= log.tailLimit) {
      log.truncated = log.truncated || log.tailBytes > 0 || rem.length > log.tailLimit;
      log.tailChunks = [rem.subarray(rem.length - log.tailLimit)];
      log.tailBytes = log.tailLimit;
    } else {
      log.tailChunks.push(rem);
      log.tailBytes += rem.length;
      if (log.tailBytes > log.tailLimit) {
        log.truncated = true;
        let excess = log.tailBytes - log.tailLimit;
        while (excess > 0 && log.tailChunks.length > 0) {
          const first = log.tailChunks[0];
          if (first.length <= excess) {
            log.tailChunks.shift();
            excess -= first.length;
          } else {
            log.tailChunks[0] = first.subarray(excess);
            excess = 0;
          }
        }
        log.tailBytes = log.tailLimit;
      }
    }
  }
}

function readLogText(log) {
  const head = log.headChunks.length ? Buffer.concat(log.headChunks) : Buffer.alloc(0);
  const tail = log.tailChunks.length ? Buffer.concat(log.tailChunks) : Buffer.alloc(0);
  if (!log.truncated) {
    return Buffer.concat([head, tail]).toString("utf8");
  }
  const omitted = Math.max(0, log.totalBytes - head.length - tail.length);
  return `${head.toString("utf8")}\n...[omitted ${omitted} bytes]...\n${tail.toString("utf8")}`;
}

export class NativeServerClient {
  constructor(spec = { name: "native" }) {
    this.spec = spec;
    this.tasks = new Map();
    this.nextTaskId = 1;
  }

  async listTools() {
    return NATIVE_TOOLS;
  }

  async callTool(toolName, args = {}) {
    switch (toolName) {
      case "read_file":
        return this._readFile(args);
      case "write_file":
        return this._writeFile(args);
      case "edit_file":
        return this._editFile(args);
      case "run_command":
        return this._runCommand(args);
      case "manage_task":
        return this._manageTask(args);
      default:
        throw new Error(`Unknown native tool: '${toolName}'`);
    }
  }

  _readFile(args) {
    const filePath = assertAbsolutePath(args.Path);
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${filePath}`);
    }

    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;

    const startLine = Number.isInteger(args.StartLine) && args.StartLine >= 1 ? args.StartLine : 1;
    const requestedEnd =
      Number.isInteger(args.EndLine) && args.EndLine >= startLine ? args.EndLine : totalLines;
    const maxEnd = Math.min(totalLines, startLine + MAX_READ_LINES - 1);
    const endLine = Math.min(requestedEnd, maxEnd);
    const lineTruncated = endLine < requestedEnd || endLine < totalLines;

    const sliceText = startLine <= totalLines ? lines.slice(startLine - 1, endLine).join("\n") : "";
    const sliceBuf = Buffer.from(sliceText, "utf8");
    const byteOffset =
      Number.isInteger(args.ByteOffset) && args.ByteOffset > 0 ? args.ByteOffset : 0;

    if (byteOffset >= sliceBuf.length && sliceBuf.length > 0) {
      return {
        path: filePath,
        totalLines,
        startLine,
        endLine,
        byteOffset,
        bytesRead: 0,
        truncated: false,
        nextByteOffset: null,
        content: "",
      };
    }

    const chunkBuf = sliceBuf.subarray(byteOffset, byteOffset + MAX_READ_BYTES);
    const byteTruncated = byteOffset + chunkBuf.length < sliceBuf.length;

    return {
      path: filePath,
      totalLines,
      startLine,
      endLine,
      byteOffset,
      bytesRead: chunkBuf.length,
      truncated: lineTruncated || byteTruncated,
      nextByteOffset: byteTruncated ? byteOffset + chunkBuf.length : null,
      content: chunkBuf.toString("utf8"),
    };
  }

  _writeFile(args) {
    const filePath = assertAbsolutePath(args.Path);
    if (typeof args.Content !== "string") {
      throw new Error("Content is required and must be a string.");
    }
    const overwrite = Boolean(args.Overwrite);
    const append = Boolean(args.Append);
    if (overwrite && append) {
      throw new Error("Append=true cannot be combined with Overwrite=true.");
    }

    const exists = fs.existsSync(filePath);
    if (exists && !overwrite && !append) {
      throw new Error(
        `File already exists: ${filePath}. Set Overwrite: true or Append: true.`
      );
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (append) {
      fs.appendFileSync(filePath, args.Content, "utf8");
    } else {
      fs.writeFileSync(filePath, args.Content, "utf8");
    }

    return {
      path: filePath,
      bytesWritten: Buffer.byteLength(args.Content, "utf8"),
      mode: append ? "append" : exists ? "overwrite" : "create",
    };
  }

  _editFile(args) {
    const filePath = assertAbsolutePath(args.Path);
    if (typeof args.Target !== "string" || args.Target.length === 0) {
      throw new Error("Target is required and must be a non-empty string.");
    }
    if (typeof args.Replacement !== "string") {
      throw new Error("Replacement is required and must be a string.");
    }
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const original = fs.readFileSync(filePath, "utf8");
    const parts = original.split(args.Target);
    const replacements = parts.length - 1;
    if (replacements === 0) {
      throw new Error(`Target string not found in ${filePath}`);
    }

    const updated = parts.join(args.Replacement);
    fs.writeFileSync(filePath, updated, "utf8");

    return {
      path: filePath,
      replacements,
    };
  }

  async _runCommand(args) {
    const commandLine = typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (!commandLine.trim()) {
      throw new Error("CommandLine is required and must be a non-empty string.");
    }
    const cwd = args.Cwd ? assertAbsolutePath(args.Cwd, "Cwd") : process.cwd();
    const isDaemon = Boolean(args.IsDaemon);
    const waitMs = isDaemon
      ? 500
      : Math.max(500, Math.min(10_000, Number(args.WaitMsBeforeAsync) || 5000));

    const taskId = `task-${this.nextTaskId++}`;
    const startedAt = Date.now();
    const isWin = process.platform === "win32";
    const proc = isWin
      ? spawn(commandLine, {
          cwd,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: true,
          windowsHide: true,
        })
      : spawn("bash", ["-c", commandLine], {
          cwd,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
        });

    const task = {
      taskId,
      commandLine,
      cwd,
      pid: proc.pid ?? null,
      isDaemon,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      stdout: createLogBuffer(),
      stderr: createLogBuffer(),
      proc,
    };
    this.tasks.set(taskId, task);

    proc.stdout.on("data", (chunk) => {
      appendLog(task.stdout, chunk);
    });
    proc.stderr.on("data", (chunk) => {
      appendLog(task.stderr, chunk);
    });

    const donePromise = new Promise((resolve) => {
      proc.on("error", (err) => {
        task.status = "failed";
        appendLog(task.stderr, Buffer.from(`${err.message}\n`, "utf8"));
        task.finishedAt = new Date().toISOString();
        resolve("done");
      });
      proc.on("close", (code, signal) => {
        task.exitCode = code;
        task.signal = signal || null;
        task.status = code === 0 ? "completed" : "failed";
        task.finishedAt = new Date().toISOString();
        resolve("done");
      });
    });

    const outcome = await Promise.race([
      donePromise,
      new Promise((resolve) => setTimeout(() => resolve("running"), waitMs)),
    ]);

    const truncated = task.stdout.truncated || task.stderr.truncated;

    if (outcome === "done") {
      return {
        status: task.status,
        taskId,
        exitCode: task.exitCode,
        signal: task.signal,
        durationMs: Date.now() - startedAt,
        stdout: readLogText(task.stdout),
        stderr: readLogText(task.stderr),
        truncated,
      };
    }

    return {
      status: "running",
      taskId,
      pid: task.pid,
      isDaemon,
      durationMs: Date.now() - startedAt,
      stdout: readLogText(task.stdout),
      stderr: readLogText(task.stderr),
      truncated,
    };
  }

  _manageTask(args) {
    const action = String(args.Action || "");
    if (action === "list") {
      return {
        tasks: Array.from(this.tasks.values()).map((t) => ({
          taskId: t.taskId,
          commandLine: t.commandLine,
          cwd: t.cwd,
          pid: t.pid,
          isDaemon: t.isDaemon,
          status: t.status,
          exitCode: t.exitCode,
          signal: t.signal,
          startedAt: t.startedAt,
          finishedAt: t.finishedAt,
        })),
      };
    }

    const taskId = String(args.TaskId || "");
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown TaskId: '${taskId}'`);
    }

    if (action === "status") {
      return {
        taskId: task.taskId,
        commandLine: task.commandLine,
        cwd: task.cwd,
        pid: task.pid,
        isDaemon: task.isDaemon,
        status: task.status,
        exitCode: task.exitCode,
        signal: task.signal,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        stdout: readLogText(task.stdout),
        stderr: readLogText(task.stderr),
        truncated: task.stdout.truncated || task.stderr.truncated,
      };
    }

    if (action === "send_input") {
      if (typeof args.Input !== "string") {
        throw new Error("Input is required for Action='send_input'.");
      }
      if (task.status !== "running" || !task.proc?.stdin?.writable) {
        throw new Error(`Task '${taskId}' is not running or stdin is closed.`);
      }
      task.proc.stdin.write(args.Input);
      return { taskId, sentBytes: Buffer.byteLength(args.Input, "utf8") };
    }

    if (action === "kill") {
      if (task.status === "running" && task.proc) {
        try {
          task.proc.kill("SIGTERM");
        } catch {}
        setTimeout(() => {
          if (task.status === "running" && task.proc) {
            try {
              task.proc.kill("SIGKILL");
            } catch {}
          }
        }, 1500).unref();
      }
      return { taskId, killed: true, status: task.status };
    }

    throw new Error(`Unsupported manage_task Action: '${action}'`);
  }

  async close() {
    for (const task of this.tasks.values()) {
      if (task.status === "running" && task.proc) {
        try {
          task.proc.kill("SIGTERM");
        } catch {}
      }
    }
    this.tasks.clear();
  }
}
