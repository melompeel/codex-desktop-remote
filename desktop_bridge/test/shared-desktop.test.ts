import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BridgeController } from "../src/bridge/controller.js";
import { BridgeStore } from "../src/domain/store.js";
import { SharedDesktop } from "../src/runtime/shared-desktop.js";

const fakeServer = String.raw`
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = (packet) => console.log(JSON.stringify(packet));
const thread = { id: "thread-1", name: "Desktop task", cwd: process.cwd(), turns: [] };
lines.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/resume") send({ id, result: { thread } });
  if (method === "thread/read") send({ id, result: { thread } });
  if (method === "windowsSandbox/setupStart") {
    send({ id, result: { started: true } });
    send({ method: "windowsSandbox/setupCompleted", params: {
      mode: params.mode, success: false, error: "fixture provisioning failure"
    } });
  }
  if (method === "turn/start") {
    thread.turns.push({ id: "turn-1", status: "inProgress", items: [] });
    send({ id, result: { turn: thread.turns[0] } });
    send({ method: "turn/started", params: { threadId: thread.id, turn: thread.turns[0] } });
    send({ method: "item/started", params: { threadId: thread.id, turnId: "turn-1",
      item: { id: "message-1", type: "agentMessage", text: "Hello" } } });
    send({ method: "item/agentMessage/delta", params: {
      threadId: thread.id, turnId: "turn-1", itemId: "message-1", delta: " world" } });
    send({ id: 33, method: "item/commandExecution/requestApproval", params: { threadId: thread.id } });
  }
  if (method === "turn/steer") send({
    id, ...(params.expectedTurnId === "turn-1" ? { result: {} } : { error: { code: -32600 } })
  });
  if (method === "turn/interrupt") {
    if (params.turnId !== "turn-1") { send({ id, error: { code: -32600 } }); return; }
    send({ id, result: {} });
    send({ method: "turn/completed", params: { threadId: thread.id, turn: { id: "turn-1", status: "interrupted" } } });
  }
  if (!method && id === 33) send({ method: "test/decision", params: result });
});
`;

describe("Shared Desktop App Server", () => {
  let shared: SharedDesktop | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await shared?.close();
    shared = undefined;
  });

  async function setup() {
    const store = new BridgeStore();
    shared = new SharedDesktop(store, async () => process.execPath, "26.1123.12889.0",
      (exe) => spawn(exe, ["-e", fakeServer], { windowsHide: true }));
    return { shared, store, url: await shared.listen() };
  }

  it("makes a historical task writable when the Desktop window does not reload the thread", async () => {
    const { shared, store, url } = await setup();
    const desktop = new WebSocket(url);
    sockets.push(desktop);
    await once(desktop, "open");
    desktop.send(JSON.stringify({ id: 1, method: "initialize", params: {} }));
    await vi.waitFor(() => expect(shared.writable).toBe(true));
    const bridge = new BridgeController(shared, store, {
      async listThreads() { return []; },
      async readThread(id) { return { id, status: "idle", turns: [] }; },
    }, undefined, { activateThread: async () => {}, timeoutMs: 100, pollIntervalMs: 10 });
    expect((await bridge.getTaskDetail("thread-1")).revision).toBe(0);
    await bridge.activateTask("thread-1");
    expect((await bridge.getTaskDetail("thread-1")).revision).toBeGreaterThan(0);
    await expect(bridge.sendMessage("thread-1", "test")).resolves.toMatchObject({ delivery: "start" });
  });

  it("uses one server session for the Desktop and authenticated Bridge operations", async () => {
    const { shared, store, url } = await setup();
    const desktop = new WebSocket(url);
    sockets.push(desktop);
    const received: Array<{ id?: number | string; method?: string; params?: unknown; result?: unknown }> = [];
    desktop.on("message", (data) => received.push(JSON.parse(data.toString())));
    await once(desktop, "open");
    const send = (packet: Record<string, unknown>) => desktop.send(JSON.stringify(packet));
    send({ id: 1, method: "initialize", params: {} });
    await vi.waitFor(() => expect(received).toContainEqual({ id: 1, result: {} }));
    expect(shared.writable).toBe(true);
    send({ id: 8, method: "windowsSandbox/setupStart", params: { mode: "elevated" } });
    await vi.waitFor(() => {
      expect(shared.sandboxSetup).toBe("failed");
      expect(received).toContainEqual({ id: 8, result: { started: true } });
      expect(received).toContainEqual({ method: "windowsSandbox/setupCompleted", params: {
        mode: "elevated", success: false, error: "fixture provisioning failure",
      } });
      expect(shared.writable).toBe(true);
    });
    send({ id: 2, method: "thread/resume", params: { threadId: "thread-1" } });
    await vi.waitFor(() => expect(store.getThread("thread-1")?.state.title).toBe("Desktop task"));
    const bridge = new BridgeController(shared, store);
    await expect(bridge.sendMessage("thread-1", "From phone")).resolves.toMatchObject({ delivery: "start" });
    await vi.waitFor(() => expect(store.listApprovals()).toHaveLength(1));
    const details = await bridge.getTaskDetail("thread-1");
    expect(details.items).toContainEqual(expect.objectContaining({ text: "Hello world" }));
    expect(details.items.map(item => item.text)).toEqual(["From phone", "Hello world"]);
    expect(received).toContainEqual(expect.objectContaining({ method: "turn/started" }));
    expect(received).not.toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^codex-remote:/) }));
    await expect(bridge.sendMessage("thread-1", "Follow-up", {
      delivery: "steer", expectedTurnId: "turn-1",
    })).resolves.toMatchObject({ delivery: "steer" });
    expect((await bridge.getTaskDetail("thread-1")).items.map(item => item.text))
      .toEqual(["From phone", "Hello world", "Follow-up"]);
    await bridge.follow("thread-1");
    expect((await bridge.getTaskDetail("thread-1")).items.filter(item => item.kind === "user").map(item => item.text))
      .toEqual(["From phone", "Follow-up"]);
    await bridge.respondToApproval("33", "decline", "phone");
    send({ id: 33, result: { decision: "accept" } });
    await bridge.interrupt("thread-1", "turn-1");
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ method: "turn/completed" })));
    expect(received.filter(({ method }) => method === "test/decision")).toEqual([
      { method: "test/decision", params: { decision: "decline" } },
    ]);
    expect(store.listApprovals()).toEqual([]);
    desktop.close();
    await vi.waitFor(() => {
      expect(shared.writable).toBe(false);
      expect(store.getThread("thread-1")).toBeNull();
    });
  });

  async function queueSession() {
    const { shared, store, url } = await setup();
    const bridge = new BridgeController(shared, store);
    const relay = new WebSocket(url + "/native");
    sockets.push(relay);
    const send = (packet: object) => relay.send(JSON.stringify({ kind: "server", raw: JSON.stringify(packet) }));
    const turn = (id: string, status = "inProgress") => send({
      method: status === "inProgress" ? "turn/started" : "turn/completed",
      params: { threadId: "q", turn: { id, status } },
    });
    const starts: string[] = [];
    const clientIds: string[] = [];
    const steers: Array<{ text: string; turn: string }> = [];
    relay.on("message", data => {
      const request = JSON.parse(data.toString());
      if (request.method === "thread/items/list") {
        send({ id: request.id, result: { data: [], nextCursor: null } });
        return;
      }
      if (request.method === "turn/start" || request.method === "turn/steer")
        clientIds.push(request.params.clientUserMessageId);
      if (request.method === "turn/steer") {
        const text = request.params.input[0].text;
        steers.push({ text, turn: request.params.expectedTurnId });
        if (text === "finish") turn("initial", "completed");
        send(text === "reject" ? { id: request.id, error: { code: -32600 } } : { id: request.id, result: {} });
        return;
      }
      if (request.method !== "turn/start") return;
      const text = request.params.input[0].text;
      starts.push(text);
      if (text === "reject") send({ id: request.id, error: { code: -32600 } });
      else {
        send({ id: request.id, result: { turn: { id: "next-" + starts.length, status: "inProgress", items: [] } } });
        turn("next-" + starts.length);
      }
    });
    await once(relay, "open");
    relay.send(JSON.stringify({ kind: "hello", ready: true, threads: [] }));
    send({ method: "thread/started", params: { thread: { id: "q", cwd: process.cwd(), turns: [] } } });
    turn("initial");
    await vi.waitFor(() => expect(store.readThread("q")?.state.turns).toHaveLength(1));
    const queue = () => bridge.getQueue("q");
    const add = (text: string, hash = queue().hash) => bridge.sendMessage("q", text, {
      delivery: "queue", expectedQueueHash: hash,
    });
    const promote = (id: string, hash = queue().hash, turnId = "initial") =>
      bridge.steerQueuedMessage("q", id, hash, turnId);
    return { starts, steers, promote, turn, bridge, queue, add, relay, store, send, clientIds };
  }

  it("shows accepted inputs exactly once across delayed events, repeated text and completion", async () => {
    const { bridge, send, clientIds, store } = await queueSession();
    const users = async () => (await bridge.getTaskDetail("q")).items.filter(i => i.kind === "user");
    const first = await bridge.sendMessage("q", "again");
    const second = await bridge.sendMessage("q", "again");
    const before = await users();
    expect(before.map(i => i.text)).toEqual(["again", "again"]);
    expect(clientIds).toEqual([first.clientUserMessageId, second.clientUserMessageId]);
    const official = { id: "actual", clientId: clientIds[1], type: "userMessage", content: [{ type: "text", text: "again" }] };
    for (const method of ["item/started", "item/completed"]) {
      send({ method, params: { threadId: "q", turnId: "initial", item: official } });
    }
    send({ method: "turn/completed", params: { threadId: "q", turn: {
      id: "initial", status: "completed", items: [official, { id: "reply", type: "agentMessage", text: "answer" }],
    } } });
    await vi.waitFor(() => expect(store.readThread("q")?.state.turns).toContainEqual(
      expect.objectContaining({ status: "completed" }),
    ));
    expect((await users()).map(i => i.id)).toEqual(before.map(i => i.id));
  });

  it("keeps a steer after its anchor when older items and an untagged echo arrive late", async () => {
    const { bridge, send, store } = await queueSession();
    const item = (id: string, text: string) => ({ id, type: "agentMessage", text });
    const snapshot = (items: object[]) => send({ method: "turn/started", params: {
      threadId: "q", turn: { id: "initial", status: "inProgress", items },
    } });
    const texts = async () => (await bridge.getTaskDetail("q")).items.map(i => i.text);
    const anchor = item("a", "first reply");
    snapshot([anchor]);
    await vi.waitFor(async () => expect(await texts()).toEqual(["first reply"]));
    await bridge.sendMessage("q", "follow-up");
    const earlier = { id: "old", type: "userMessage", content: [{ type: "text", text: "follow-up" }] };
    const later = item("b", "second reply");
    snapshot([earlier, anchor, later]);
    await vi.waitFor(async () => expect(await texts()).toContain("second reply"));
    const expected = ["follow-up", "first reply", "follow-up", "second reply"];
    expect(await texts()).toEqual(expected);
    const revision = store.readThread("q")!.revision;
    snapshot([earlier, anchor, later, { ...earlier, id: "late", clientId: null }]);
    await vi.waitFor(() => expect(store.readThread("q")!.revision).toBeGreaterThan(revision));
    expect(await texts()).toEqual(expected);
  });

  it("shows queued inputs only after dispatch or steering, never on rejection", async () => {
    const { bridge, add, promote, queue, starts, turn } = await queueSession();
    const users = async () => (await bridge.getTaskDetail("q")).items.filter(i => i.kind === "user").map(i => i.text);
    await expect(bridge.sendMessage("q", "reject")).rejects.toThrow("desktop-app-server-request-failed");
    await add("later");
    const id = (await add("now")).queuedMessageId!;
    expect(await users()).toEqual([]);
    await promote(id);
    expect(await users()).toEqual(["now"]);
    turn("initial", "completed");
    await vi.waitFor(async () => expect(await users()).toEqual(["now", "later"]));
    expect(starts).toEqual(["later"]);
    expect(queue().messages).toEqual([]);
  });

  it("steers only the selected queue item and preserves the remaining order", async () => {
    const { starts, steers, promote, turn, bridge, queue, add } = await queueSession();
    expect(bridge.capabilities.queueSteer).toBe(true);
    await add("first");
    const id = (await add("middle")).queuedMessageId!;
    const stale = queue().hash;
    await add("last");
    await expect(promote(id, stale)).rejects.toThrow("queue-hash-conflict");
    await expect(promote(id, queue().hash, "previous")).rejects.toThrow("stale-turn-id");
    await expect(promote("missing")).rejects.toThrow("queued-message-not-found");
    const pending = promote(id);
    await expect(promote(id)).rejects.toThrow("queue-steer-in-progress");
    await pending;
    expect(steers).toEqual([{ text: "middle", turn: "initial" }]);
    expect(queue().messages.map(m => m.text)).toEqual(["first", "last"]);
    turn("initial", "completed");
    await vi.waitFor(() => expect(starts).toEqual(["first"]));
    expect(queue().messages.map(m => m.text)).toEqual(["last"]);
  });

  it("keeps the original queue on an explicit steer rejection", async () => {
    const { queue, add, promote } = await queueSession();
    const id = (await add("reject")).queuedMessageId!;
    await add("later");
    const original = queue();
    await expect(promote(id)).rejects.toThrow("desktop-app-server-request-failed");
    expect(queue()).toEqual(original);
  });

  it("does not start the promoted item again when completion precedes the steer reply", async () => {
    const { starts, steers, queue, add, promote } = await queueSession();
    const id = (await add("finish")).queuedMessageId!;
    await add("later");
    await promote(id);
    await vi.waitFor(() => expect(starts).toEqual(["later"]));
    expect(steers).toEqual([{ text: "finish", turn: "initial" }]);
    expect(queue().messages).toEqual([]);
  });

  it("runs one queued text per successful turn, with cancellation and duplicate completion protection", async () => {
    const { starts, turn, bridge, queue, add, relay, store } = await queueSession();
    expect(bridge.capabilities.queue).toBe(true);
    const empty = queue().hash;
    await expect(bridge.sendMessage("q", "old turn", {
      delivery: "queue", expectedQueueHash: empty, expectedTurnId: "old",
    })).rejects.toThrow("stale-turn-id");
    await add("first");
    await expect(add("stale", empty)).rejects.toThrow("queue-hash-conflict");
    const cancelled = await add("cancel");
    await add("second");
    await bridge.cancelQueuedMessage("q", cancelled.queuedMessageId!, queue().hash);
    expect(queue().messages.map(m => m.text)).toEqual(["first", "second"]);
    expect(starts).toEqual([]);
    turn("initial", "completed");
    turn("initial", "completed");
    await vi.waitFor(() => expect(store.readThread("q")?.state.turns).toHaveLength(2));
    expect(starts).toEqual(["first"]);
    expect(queue().messages.map(m => m.text)).toEqual(["second"]);
    turn("next-1", "completed");
    await vi.waitFor(() => expect(starts).toEqual(["first", "second"]));
    expect(queue().messages).toEqual([]);
    relay.close();
    await vi.waitFor(() => expect(store.getQueue("q")).toBeNull());
  });

  it.each(["interrupted", "failed", "rejected"])("pauses follow-ups after %s without replay", async status => {
    const { starts, turn, queue, add, bridge, store } = await queueSession();
    await add("reject");
    await add("later");
    turn("initial", status === "rejected" ? "completed" : status);
    await vi.waitFor(() => expect(queue().messages[0]?.paused).toBe(true));
    turn("manual");
    turn("manual", "completed");
    await vi.waitFor(() => expect(store.readThread("q")?.state.turns).toContainEqual(
      expect.objectContaining({ id: "manual", status: "completed" }),
    ));
    expect(starts).toEqual(status === "rejected" ? ["reject"] : []);
    expect(queue().messages.map(m => m.text)).toEqual(["reject", "later"]);
    for (const message of queue().messages) await bridge.cancelQueuedMessage("q", message.id, queue().hash);
    expect(queue().messages).toEqual([]);
  });

  it("rejects a browser Origin and connections without the launch URL", async () => {
    const { url } = await setup();
    const browser = new WebSocket(url, { origin: "http://127.0.0.1" });
    const unknown = new WebSocket(new URL("/", url));
    sockets.push(browser, unknown);
    await Promise.all([
      expect(once(browser, "open")).rejects.toThrow("403"),
      expect(once(unknown, "open")).rejects.toThrow("404"),
    ]);
  });

  it("keeps the Desktop CLI alive when the Bridge rejects a handshake and then recovers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-remote-reject-"));
    const endpoint = join(directory, "endpoint");
    const rejected = createServer((_, res) => res.writeHead(503).end());
    rejected.listen(0, "127.0.0.1");
    await once(rejected, "listening");
    const address = rejected.address();
    if (!address || typeof address === "string") throw new Error("no port");
    await writeFile(endpoint, `ws://127.0.0.1:${address.port}/desktop/${"a".repeat(43)}/native`);
    const script = fileURLToPath(new URL("../src/runtime/native-desktop-relay.ts", import.meta.url));
    const relay = spawn(process.execPath, ["--import", "tsx", script, process.execPath, endpoint, "-e", fakeServer]);
    const closed = once(relay, "close");
    let diagnostic = "";
    relay.stderr.on("data", chunk => diagnostic += chunk);
    const received: Array<{id?: number}> = [];
    createInterface({ input: relay.stdout }).on("line", line => received.push(JSON.parse(line)));
    try {
      relay.stdin.write(JSON.stringify({ id: 1, method: "initialize" }) + "\n");
      await once(rejected, "request");
      const { shared } = await setup();
      await shared.publishNativeEndpoint(endpoint);
      await vi.waitFor(() => expect(shared.writable || relay.exitCode !== null).toBe(true), 6_000);
      expect(relay.exitCode, diagnostic).toBeNull();
      relay.stdin.write(JSON.stringify({ id: 2, method: "thread/resume" }) + "\n");
      await vi.waitFor(() => expect(received.some(r => r.id === 2)).toBe(true));
    } finally {
      rejected.close();
      relay.stdin.end();
      await closed;
      await rm(endpoint, { force: true });
      await rmdir(directory);
    }
  }, 12_000);

  it("resumes a known native thread once on the same connection and loads only its latest page", async () => {
    const { shared, store, url } = await setup();
    const relay = new WebSocket(url + "/native");
    sockets.push(relay);
    const calls: string[] = [];
    const activateThread = vi.fn(async () => {});
    const bridge = new BridgeController(shared, store, {
      async listThreads() { return []; },
      async hasThread(id) { return id === "large"; },
    }, undefined, { activateThread, timeoutMs: 100, pollIntervalMs: 10 });
    relay.on("message", data => {
      const { id, method, params } = JSON.parse(data.toString());
      calls.push(method);
      if (method === "thread/resume") expect(params).toEqual({ threadId: "large", excludeTurns: true });
      const result = method === "thread/resume"
        ? { thread: { id: "large", status: { type: "idle" }, turns: [] } }
        : { data: [{ turnId: "t", item: { id: "i", type: "agentMessage", text: "latest" } }] };
      relay.send(JSON.stringify({ kind: "server", raw: JSON.stringify({ id, result }) }));
    });
    await once(relay, "open");
    relay.send(JSON.stringify({ kind: "hello", ready: true, threads: [] }));
    await vi.waitFor(() => expect(shared.writable).toBe(true));
    await expect(bridge.activateTask("unknown")).rejects.toThrow("task-detail-not-found");
    await Promise.all([bridge.activateTask("large"), bridge.activateTask("large")]);
    expect((await bridge.getTaskDetail("large")).items[0]?.text).toBe("latest");
    expect(calls).toEqual(["thread/resume", "thread/items/list"]);
    expect(activateThread).not.toHaveBeenCalled();
  });

  it("restores native threads without replaying full rollouts or blocking readiness", async () => {
    const { shared, url } = await setup();
    const relay = new WebSocket(url + "/native");
    sockets.push(relay);
    const reads: boolean[] = [];
    relay.on("message", data => {
      const request = JSON.parse(data.toString());
      if (request.method === "thread/read") reads.push(request.params.includeTurns);
      // Simulate a very large thread whose history cannot be returned.
    });
    await once(relay, "open");
    relay.send(JSON.stringify({ kind: "hello", ready: true, threads: ["large", "other"] }));
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
    expect(reads).not.toContain(true);
    expect(shared.writable).toBe(true);
    await expect(shared.discoverOwner("other")).resolves.toBe("shared-app-server");
  });

  it("pages a native rollout on demand and preserves live items during an older read", async () => {
    const { shared, store, url } = await setup();
    const bridge = new BridgeController(shared, store);
    const relay = new WebSocket(url + "/native");
    sockets.push(relay);
    const reads: unknown[] = [];
    const item = (id: string) => ({ id, type: "agentMessage", text: id });
    const send = (packet: object) => relay.send(JSON.stringify({ kind: "server", raw: JSON.stringify(packet) }));
    relay.on("message", data => {
      const { id, method, params } = JSON.parse(data.toString());
      if (method === "thread/read") {
        reads.push(params.includeTurns);
        send({ id, result: { thread: { id: "large", status: { type: "active" } } } });
      } else if (method === "thread/turns/list") {
        send({ id, result: { data: [{ id: "t", status: "inProgress" }] } });
      } else if (method === "thread/items/list") {
        reads.push(params.cursor ?? "first");
        if (params.cursor) send({ method: "item/completed", params: {
          threadId: "large", turnId: "t", item: item("live"),
        } });
        send({ id, result: { data: [{ turnId: "t", item: item(params.cursor ? "earlier" : "latest") }],
          nextCursor: params.cursor ? null : "older" } });
      }
    });
    await once(relay, "open");
    relay.send(JSON.stringify({ kind: "hello", ready: true, threads: ["large"] }));
    await vi.waitFor(() => expect(store.readThread("large")?.state.turns).toHaveLength(1));
    await Promise.all([bridge.follow("large"), bridge.follow("large")]);
    const latest = await bridge.getTaskDetail("large");
    expect(latest.activeTurnId).toBe("t");
    expect(latest.items.map(row => row.text)).toEqual(["latest"]);
    expect(latest.hasMoreHistory).toBe(true);
    expect(reads).toEqual([false, "first"]);
    const older = await bridge.getTaskDetail("large", { cursor: latest.historyCursor! });
    expect(older.items.map(row => row.text)).toEqual(["earlier"]);
    expect(older.hasMoreHistory).toBe(false);
    expect((await bridge.getTaskDetail("large")).items.map(row => row.text)).toEqual(["earlier", "latest", "live"]);
    expect(reads).toEqual([false, "first", "older"]);
  });

  it("reattaches to the same Desktop-owned server after a Bridge restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-remote-native-"));
    const endpoint = join(directory, "endpoint");
    const script = fileURLToPath(new URL("../src/runtime/native-desktop-relay.ts", import.meta.url));
    const relay = spawn(process.execPath, ["--import", "tsx", script, process.execPath, endpoint, "-e", fakeServer]);
    const closed = once(relay, "close");
    const received: Array<Record<string, unknown>> = [];
    createInterface({ input: relay.stdout }).on("line", (raw) => received.push(JSON.parse(raw)));
    const send = (packet: Record<string, unknown>) => relay.stdin.write(JSON.stringify(packet) + "\n");
    try {
      send({ id: 1, method: "initialize", params: {} });
      send({ id: 2, method: "thread/resume", params: { threadId: "thread-1" } });
      await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ id: 2 })), 5_000);

      const first = await setup();
      await first.shared.publishNativeEndpoint(endpoint);
      await vi.waitFor(() => expect(first.shared.writable).toBe(true), 5_000);
      await first.shared.startTurn("thread-1", "From phone");
      await vi.waitFor(() => expect(first.store.listApprovals()).toHaveLength(1));
      await first.shared.close();
      expect(relay.exitCode).toBeNull();

      const second = await setup();
      await second.shared.publishNativeEndpoint(endpoint);
      await vi.waitFor(() => expect(second.shared.writable).toBe(true), 5_000);
      expect(second.store.listApprovals()).toHaveLength(1);
      await second.shared.respondToApproval("thread-1", "33", "command", "decline");
      send({ id: 33, result: { decision: "accept" } });
      await second.shared.interrupt("thread-1", "turn-1");
      await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ method: "turn/completed" })));
      expect(received.filter(({ method }) => method === "test/decision")).toEqual([
        { method: "test/decision", params: { decision: "decline" } },
      ]);
    } finally {
      relay.stdin.end();
      await closed;
      await rm(endpoint, { force: true });
      await rmdir(directory);
    }
  }, 20_000);
});
