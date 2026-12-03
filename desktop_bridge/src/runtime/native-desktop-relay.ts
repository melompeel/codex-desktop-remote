import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

type Message = Record<string, unknown> & { id?: string | number; method?: string };
const MAX_BYTES = 64 * 1024 * 1024;
const BRIDGE_PREFIX = "codex-remote:";
const TRACKED_CALLS = new Set(["initialize", "thread/resume", "thread/start", "thread/fork"]);

function message(raw: string): Message | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Message;
  } catch {}
  return undefined;
}

const [executable, endpointFile, ...args] = process.argv.slice(2);
if (!executable || !endpointFile) process.exit(2);

const server = spawn(executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
const incoming = createInterface({ input: process.stdin, crlfDelay: Infinity });
const outgoing = createInterface({ input: server.stdout, crlfDelay: Infinity });
const calls = new Map<string | number, string>();
const threads = new Set<string>();
const requests = new Map<string | number, Message>();
let setup: "complete" | "failed" | null = null;
let ready = false;
let socket: WebSocket | null = null;
let stopped = false;

function send(packet: object): void {
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_BYTES) { socket.close(); return; }
  socket.send(JSON.stringify(packet));
}

function state(kind: "hello" | "ready"): void {
  send({ kind, ready, threads: [...threads], sandboxSetup: setup, approvals: [...requests.values()] });
}

function writeToServer(raw: string, packet: Message, fromBridge: boolean): boolean {
  if (!server.stdin.writable || server.stdin.writableLength + Buffer.byteLength(raw) > MAX_BYTES) return false;
  const { id, method } = packet;
  if (id != null && !method) {
    if (!requests.has(id)) return false;
    requests.delete(id);
  }
  if (id != null && method && TRACKED_CALLS.has(method)) calls.set(id, method);
  if (!fromBridge) send({ kind: "desktop", raw });
  server.stdin.write(raw + "\n");
  return true;
}

incoming.on("line", (raw) => {
  const packet = message(raw);
  if (packet) writeToServer(raw, packet, false);
  else server.stdin.write(raw + "\n");
});
incoming.once("close", () => {
  server.stdin.end();
  setTimeout(() => server.kill(), 3_000).unref();
});
server.stdin.on("error", () => server.kill());
server.on("error", (error) => { console.error(error.message); process.exit(1); });
server.once("close", (code) => {
  stopped = true;
  socket?.close();
  // Wait for stdout to flush so the Desktop sees final protocol messages.
  process.stdout.write("", () => process.exit(code ?? 1));
});

outgoing.on("line", (raw) => {
  const packet = message(raw);
  if (!packet) { process.stdout.write(raw + "\n"); return; }
  const { id, method } = packet;
  const params = packet.params as { threadId?: string; thread?: { id?: string }; requestId?: string | number; success?: boolean } | undefined;
  const browserResponse = !method && typeof id === "string" && id.startsWith(BRIDGE_PREFIX);
  if (!browserResponse) {
    const writable = process.stdout.write(raw + "\n");
    if (!writable) {
      outgoing.pause();
      process.stdout.once("drain", () => outgoing.resume());
    }
  }
  send({ kind: "server", raw });

  if (id != null && method) {
    requests.set(id, packet);
    return;
  }
  if (id != null) {
    const call = calls.get(id);
    calls.delete(id);
    if (call === "initialize" && packet.result && !packet.error) {
      ready = true;
      state("ready");
    }
    if (call === "thread/start" || call === "thread/resume" || call === "thread/fork") {
      const threadId = (packet.result as { thread?: { id?: string } } | undefined)?.thread?.id;
      if (typeof threadId === "string") threads.add(threadId);
    }
  } else if (method === "thread/started" && typeof params?.thread?.id === "string") {
    threads.add(params.thread.id);
  } else if (method === "thread/closed" && typeof params?.threadId === "string") {
    threads.delete(params.threadId);
    for (const [requestId, request] of requests) {
      if ((request.params as { threadId?: string } | undefined)?.threadId === params.threadId) requests.delete(requestId);
    }
  } else if (method === "serverRequest/resolved" && params?.requestId != null) {
    requests.delete(params.requestId);
  } else if (method === "windowsSandbox/setupCompleted" && typeof params?.success === "boolean") {
    setup = params.success ? "complete" : "failed";
  }
});

async function connect(file: string): Promise<void> {
  const url = (await readFile(file, "utf8")).trim();
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/desktop\/[\w-]{43}\/native$/.test(url)) return;
  const connection = new WebSocket(url);
  socket = connection;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => connection.close(), 3_000);
    connection.addEventListener("open", () => {
      clearTimeout(timeout);
      state("hello");
    });
    connection.addEventListener("close", () => {
      clearTimeout(timeout);
      if (socket === connection) socket = null;
      resolve();
    }, { once: true });
    connection.addEventListener("error", () => connection.close());
    connection.addEventListener("message", ({ data }) => {
      if (typeof data !== "string" || Buffer.byteLength(data) > MAX_BYTES) return;
      const request = message(data);
      if (!request) return;
      if (typeof request.receipt === "string" && typeof request.raw === "string") {
        const approval = message(request.raw);
        const accepted = approval != null && approval.id != null && !approval.method
          && writeToServer(request.raw, approval, true);
        send({ kind: "answer", receipt: request.receipt, accepted });
      } else if (typeof request.id === "string" && request.id.startsWith(BRIDGE_PREFIX) && request.method) {
        writeToServer(data, request, true);
      }
    });
  });
}

while (!stopped) {
  await connect(endpointFile).catch(() => undefined);
  await delay(1_000);
}
