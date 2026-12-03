import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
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
    expect(received).toContainEqual(expect.objectContaining({ method: "turn/started" }));
    expect(received).not.toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^codex-remote:/) }));
    await expect(bridge.sendMessage("thread-1", "Follow-up", {
      delivery: "steer", expectedTurnId: "turn-1",
    })).resolves.toMatchObject({ delivery: "steer" });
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
