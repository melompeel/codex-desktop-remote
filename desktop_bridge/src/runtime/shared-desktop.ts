import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";

import Fastify from "fastify";
import websocket from "@fastify/websocket";
import type WebSocket from "ws";

import type { CodexControlPort, TaskCreatorPort } from "../bridge/controller.js";
import type { BridgeStore } from "../domain/store.js";
import { presentThread, type TimelinePageOptions } from "../domain/presentation.js";
import type { ApprovalDecision, ApprovalKind, TurnMessageOptions } from "../ipc/adapter.js";
import type { IpcFrame } from "../ipc/types.js";
import { findCodexDesktopAppExecutable } from "./desktop.js";

type Json = Record<string, unknown>;
type RpcId = string | number;
type Pending = { resolve: (value: Json) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

const APPROVALS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
]);
const MAX_BYTES = 64 * 1024 * 1024;
const RESERVED_PREFIX = "codex-remote:";

interface DesktopSession {
  transport: DesktopTransport;
  ready: boolean;
  sandboxSetup: "failed" | "complete" | null;
  pending: Map<RpcId, Pending>;
  frontendCalls: Map<RpcId, string>;
  requests: Map<RpcId, Json>;
  answered: Set<RpcId>;
  threads: Map<string, Json>;
  historyReads: Map<string, Promise<IpcFrame>>;
  historyCursors: Map<string, string | null>;
  accepted: Map<string, Map<string, AcceptedInput[]>>;
}

type AcceptedInput = {
  clientId: string;
  content: Json[];
  position: number;
  afterId?: string;
  serverId?: string;
};

interface DesktopTransport {
  forward(raw: string): void;
  write(raw: string): boolean;
  close(): void;
  answer?(raw: string): Promise<void>;
}

export class SharedDesktop implements CodexControlPort, TaskCreatorPort {
  private readonly app = Fastify({ logger: false });
  private readonly route = "/desktop/" + randomBytes(32).toString("base64url");
  private readonly events = new EventEmitter();
  private session: DesktopSession | null = null;
  private desktopUrl: string | null = null;

  constructor(
    private readonly store: BridgeStore,
    private readonly resolveServer: () => Promise<string>,
    private readonly desktopVersion: string | null,
    private readonly spawnServer = spawnLocalServer,
  ) {}

  get writable() { return this.session?.ready === true; }
  get sandboxSetup() { return this.session?.sandboxSetup ?? null; }
  get compatibility() {
    return {
      supported: true,
      verified: false,
      mode: "best-effort" as const,
      expected: "App Server JSON-RPC",
      installed: this.desktopVersion,
    };
  }

  async listen(): Promise<string> {
    await this.app.register(websocket, { options: { maxPayload: MAX_BYTES } });
    this.app.get(this.route, {
      websocket: true,
      preValidation: async (request, reply) => {
        if (request.headers.origin || request.socket.remoteAddress !== "127.0.0.1") {
          await reply.code(403).send();
        }
      },
    }, (socket) => this.accept(socket));
    this.app.get(this.route + "/native", {
      websocket: true,
      preValidation: async (request, reply) => {
        if (request.headers.origin || request.socket.remoteAddress !== "127.0.0.1") {
          await reply.code(403).send();
        }
      },
    }, (socket) => this.acceptNative(socket));
    const address = await this.app.listen({ host: "127.0.0.1", port: 0 });
    this.desktopUrl = address.replace(/^http:/, "ws:") + this.route;
    return this.desktopUrl;
  }

  async publishNativeEndpoint(file: string): Promise<void> {
    if (!this.desktopUrl) throw new Error("desktop-app-server-unavailable");
    const temporary = file + "." + randomUUID();
    await writeFile(temporary, this.desktopUrl + "/native", { flag: "wx" });
    await rename(temporary, file);
  }

  onConnectionChange(callback: () => void): void {
    this.events.on("connection", callback);
  }

  async openDesktop(): Promise<void> {
    if (this.writable) return;
    if (!this.desktopUrl) throw new Error("desktop-app-server-unavailable");
    const executable = await findCodexDesktopAppExecutable();
    if (!executable) throw new Error("desktop-executable-not-found");
    const child = spawn(executable, [], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        CODEX_APP_SERVER_WS_URL: this.desktopUrl,
        CODEX_APP_SERVER_FORCE_CLI: "0",
      },
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();
  }

  async close(): Promise<void> {
    this.desktopUrl = null;
    if (this.session) this.disconnect(this.session);
    await this.app.close();
  }

  async discoverOwner(threadId: string): Promise<string> {
    if (!this.session?.ready || !this.session.threads.has(threadId)) {
      throw new Error("desktop-owner-unavailable");
    }
    return "shared-app-server";
  }

  async resumeThread(threadId: string): Promise<void> {
    const session = this.requireSession();
    if (session.threads.has(threadId)) {
      await this.loadHistory(threadId);
      return;
    }
    // Keep the existing desktop session and its permissions. Native relays
    // paginate items separately so a large rollout never crosses the socket.
    const result = await this.call(session, { method: "thread/resume", params: {
      threadId, ...(session.transport.answer ? { excludeTurns: true } : {}),
    } });
    if (this.session !== session) throw new Error("desktop-app-server-unavailable");
    const thread = record(result.thread);
    if (thread?.id !== threadId) throw new Error("desktop-thread-mismatch");
    // A concurrent Desktop resume or thread/started may already have published live turns.
    if (!session.threads.has(threadId)) this.ingestThread(session, thread);
    await this.restoreActiveTurn(session, threadId, session.threads.get(threadId)!);
  }

  async loadHistory(threadId: string): Promise<IpcFrame> {
    await this.discoverOwner(threadId);
    const session = this.requireSession();
    if (session.historyCursors.has(threadId)) return success();
    return this.fetchHistory(session, threadId);
  }

  async prepareHistoryPage(threadId: string, page: TimelinePageOptions): Promise<boolean> {
    const session = this.session;
    if (!session?.transport.answer || !session.threads.has(threadId)) return false;
    if (!session.historyCursors.has(threadId)) {
      try {
        await this.fetchHistory(session, threadId);
      } catch (error) {
        // A newly created thread may not have a persisted rollout yet.
        if (page.cursor || !this.store.readThread(threadId)) throw error;
        return false;
      }
    }
    // Local cursors are item anchors. Consume upstream pages only at the cached
    // boundary, skipping batches containing only non-displayable events.
    const seen = new Set<string>();
    while (this.session === session) {
      const cursor = session.historyCursors.get(threadId);
      if (!cursor) break;
      const live = this.store.readThread(threadId);
      if (!live || presentThread(live, page).items.length) return true;
      if (seen.has(cursor) || seen.size >= 10) throw new Error("history-cursor-expired");
      seen.add(cursor);
      await this.fetchHistory(session, threadId);
    }
    return false;
  }

  private fetchHistory(session: DesktopSession, threadId: string): Promise<IpcFrame> {
    const pending = session.historyReads.get(threadId);
    if (pending) return pending;
    const read = this.readHistory(session, threadId).finally(() => session.historyReads.delete(threadId));
    session.historyReads.set(threadId, read);
    return read;
  }

  private async readHistory(session: DesktopSession, threadId: string): Promise<IpcFrame> {
    if (session.transport.answer) {
      try {
        const cursor = session.historyCursors.get(threadId);
        const result = await this.request("thread/items/list", {
          threadId, limit: 50, sortDirection: "desc", ...(cursor ? { cursor } : {}),
        });
        const current = session.threads.get(threadId);
        if (this.session !== session || !current) throw new Error("desktop-owner-unavailable");
        const next = typeof result.nextCursor === "string" ? result.nextCursor : null;
        if (next && next === cursor) throw new Error("history-cursor-expired");
        const turns = mergeHistory(array(result.data), array(current.turns));
        session.historyCursors.set(threadId, next);
        this.ingestThread(session, { id: threadId, turns });
        return success();
      } catch (error) {
        // Only legacy servers without item pagination need a full snapshot.
        if (!(error instanceof Error && error.message === "desktop-method-not-found")
          || this.session !== session || session.historyCursors.has(threadId)) throw error;
      }
    }
    const version = this.store.readThread(threadId)?.revision;
    const result = await this.request("thread/read", { threadId, includeTurns: true });
    if (this.session !== session) throw new Error("desktop-app-server-unavailable");
    const thread = record(result.thread);
    // A snapshot read must not overwrite live notifications received while it was in flight.
    if (thread && session.threads.has(threadId) && version === this.store.readThread(threadId)?.revision) {
      if (session.transport.answer) session.historyCursors.set(threadId, null);
      this.ingestThread(session, thread, true);
    }
    return success();
  }

  async materialize({ cwd, model, effort }: Parameters<TaskCreatorPort["materialize"]>[0]) {
    const session = this.requireSession();
    const result = await this.request("thread/start", {
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { config: { model_reasoning_effort: effort } } : {}),
    });
    const thread = record(result.thread);
    if (!thread || typeof thread.id !== "string") throw new Error("desktop-thread-not-found");
    this.ingestThread(session, thread, true);
    return { threadId: thread.id };
  }

  async startTurn(threadId: string, text: string, options: TurnMessageOptions = {}): Promise<IpcFrame> {
    await this.discoverOwner(threadId);
    await this.submitInput(this.requireSession(), threadId, text, options);
    return success();
  }

  private async submitInput(session: DesktopSession, threadId: string, text: string,
    options: TurnMessageOptions, expectedTurnId?: string): Promise<void> {
    const clientId = options.clientUserMessageId ?? randomUUID();
    const input = turnInput(text, options);
    const params = { threadId, input, clientUserMessageId: clientId };
    const previous = expectedTurnId && array(this.store.readThread(threadId)?.state.turns)
      .find(t => t.id === expectedTurnId);
    const previousItems = previous ? array(previous.items) : [];
    const afterId = previousItems.at(-1)?.id;
    const settings = record(session.threads.get(threadId)?.latestThreadSettings);
    const result = await this.call(session, expectedTurnId
      ? { method: "turn/steer", params: { ...params, expectedTurnId } }
      : { method: "turn/start", params: {
        ...params,
        ...(typeof settings?.model === "string" ? { model: settings.model } : {}),
        ...(typeof settings?.effort === "string" ? { effort: settings.effort } : {}),
      } });
    // An acknowledged input is not guaranteed to be in the Desktop's event
    // stream. Keep it in the shared timeline, never in the outbound queue.
    const thread = session.threads.get(threadId);
    const turn = record(result.turn);
    const turnId = expectedTurnId ?? turn?.id;
    if (this.session !== session || !thread || typeof turnId !== "string") return;
    const turns = array(thread.turns);
    if (!turns.some(t => t.id === turnId)) {
      if (!turn || expectedTurnId) return;
      session.threads.set(threadId, { ...thread, turns: [...turns, turn] });
    }
    const accepted = session.accepted.get(threadId) ?? new Map<string, AcceptedInput[]>();
    const messages = accepted.get(turnId) ?? [];
    if (messages.some(m => m.clientId === clientId)) return;
    messages.push({
      clientId, content: input, position: previousItems.length,
      ...(typeof afterId === "string" ? { afterId } : {}),
    });
    accepted.set(turnId, messages);
    session.accepted.set(threadId, accepted);
    this.publish(session, threadId);
  }

  async setQueuedFollowUps(threadId: string, messages: Json[]): Promise<IpcFrame> {
    // The controller checks the queue hash. Replace synchronously before another
    // phone or a completion event can act on the same snapshot.
    const session = this.requireSession();
    const current = this.store.getQueue(threadId);
    if (!session.threads.has(threadId) || !current) throw new Error("queue-state-unavailable");
    if (current.messages.some(m => m.steering)) throw new Error("queue-steer-in-progress");
    if (messages.length > current.messages.length) {
      this.activeTurn(threadId);
      if (current.messages.some(m => m.paused)) throw new Error("queue-paused");
    }
    this.store.applyQueueSnapshot(threadId, messages);
    return success();
  }

  async steerQueuedMessage(threadId: string, messageId: string, expectedQueueHash: string, expectedTurnId: string) {
    const session = this.requireSession();
    const { messages } = this.store.assertQueueHash(threadId, expectedQueueHash);
    if (messages.some(m => m.steering)) throw new Error("queue-steer-in-progress");
    if (messages.some(m => m.paused)) throw new Error("queue-paused");
    const selected = messages.find(m => m.id === messageId);
    if (!selected) throw new Error("queued-message-not-found");
    if (this.activeTurn(threadId) !== expectedTurnId) throw new Error("stale-turn-id");

    // Reserve the item before writing. A completion can arrive before the RPC reply.
    const pending = this.store.applyQueueSnapshot(threadId,
      messages.map(m => m === selected ? { ...m, steering: true } : m));
    let accepted = false;
    let rejected = false;
    try {
      await this.submitInput(session, threadId, selected.text, { clientUserMessageId: selected.id }, expectedTurnId);
      accepted = true;
    } catch (error) {
      rejected = error instanceof Error && error.message === "desktop-app-server-request-failed";
      throw error;
    } finally {
      // Never restore a closed queue, or retry a steer with an uncertain outcome.
      if (this.session === session && this.store.getQueue(threadId)?.hash === pending.hash) {
        const last = array(session.threads.get(threadId)?.turns).at(-1);
        const status = last?.id === expectedTurnId ? last.status : "interrupted";
        const remaining = accepted ? messages.filter(m => m !== selected) : messages;
        const pause = !accepted && (!rejected || status !== "inProgress");
        this.store.applyQueueSnapshot(threadId, pause ? remaining.map(m => ({ ...m, paused: true })) : remaining);
        if (accepted && status !== "inProgress") this.advanceQueue(session, threadId, status);
      }
    }
  }

  private advanceQueue(session: DesktopSession, threadId: string, status: unknown): void {
    const messages = this.store.getQueue(threadId)?.messages ?? [];
    const [head, ...rest] = messages;
    if (!head || head.paused || messages.some(m => m.steering)) return;
    if (status !== "completed") {
      this.store.applyQueueSnapshot(threadId, messages.map(m => ({ ...m, paused: true })));
      return;
    }
    // Claim exactly one entry before writing to this session. A timeout does
    // not tell us whether the server started the turn, so never retry it.
    this.store.applyQueueSnapshot(threadId, rest);
    void this.store.dispatchQueued(() =>
      this.submitInput(session, threadId, head.text, { clientUserMessageId: head.id })).catch(() => {
      if (this.session !== session || !session.threads.has(threadId)) return;
      const current = this.store.getQueue(threadId);
      if (!current) return;
      this.store.applyQueueSnapshot(threadId, [head, ...current.messages].map(m => ({ ...m, paused: true })));
    });
  }

  async steer(threadId: string, text: string, options: TurnMessageOptions = {}): Promise<IpcFrame> {
    await this.discoverOwner(threadId);
    await this.submitInput(this.requireSession(), threadId, text, options, this.activeTurn(threadId));
    return success();
  }

  async interrupt(threadId: string, expectedTurnId?: string): Promise<IpcFrame> {
    await this.discoverOwner(threadId);
    const turnId = this.activeTurn(threadId);
    if (expectedTurnId && expectedTurnId !== turnId) throw new Error("stale-turn-id");
    await this.request("turn/interrupt", { threadId, turnId });
    return success();
  }

  async updateThreadSettings(threadId: string, settings: { model: string; effort: string }): Promise<IpcFrame> {
    await this.discoverOwner(threadId);
    const session = this.requireSession();
    const thread = session.threads.get(threadId)!;
    session.threads.set(threadId, { ...thread, latestThreadSettings: { ...settings } });
    this.publish(session, threadId);
    return success();
  }

  async respondToApproval(threadId: string, requestId: string, kind: ApprovalKind, decision: ApprovalDecision): Promise<IpcFrame> {
    const session = this.requireSession();
    const request = findRequest(session, requestId, threadId);
    const params = record(request?.params);
    if (!request || !params) throw new Error("approval-already-resolved");
    const result = kind === "permission"
      ? { permissions: decision === "accept" ? record(params.permissions) ?? {} : {}, scope: "turn" }
      : { decision };
    await this.answer(session, request.id as RpcId, result);
    return success();
  }

  async respondToUserInput(threadId: string, requestId: string, response: Json): Promise<IpcFrame> {
    const session = this.requireSession();
    const request = findRequest(session, requestId, threadId);
    if (!request || request.method !== "item/tool/requestUserInput") throw new Error("approval-already-resolved");
    await this.answer(session, request.id as RpcId, response);
    return success();
  }

  private accept(socket: WebSocket): void {
    // Claim the only Desktop slot before resolving the executable.
    if (this.session || this.accepting) { socket.close(1013, "Desktop already connected"); return; }
    this.accepting = true;
    let active: DesktopSession | null = null;
    const queued: string[] = [];
    socket.on("message", (payload, binary) => {
      if (binary) { socket.close(1003, "JSON text required"); return; }
      if (active) this.fromDesktop(active, payload.toString());
      else if (queued.length < 16) queued.push(payload.toString());
      else socket.close(1009, "Too many startup messages");
    });
    socket.once("close", () => { if (active) this.disconnect(active); });
    socket.on("error", () => { if (active) this.disconnect(active); });
    void this.resolveServer().then((executable) => {
      if (socket.readyState !== socket.OPEN) return;
      const child = this.spawnServer(executable);
      const session = this.newSession({
        forward: (raw) => {
          if (socket.readyState !== socket.OPEN || socket.bufferedAmount > MAX_BYTES) {
            socket.terminate();
            return;
          }
          socket.send(raw);
        },
        write: (raw) => {
          if (!child.stdin.writable || child.stdin.writableLength + Buffer.byteLength(raw) > MAX_BYTES) return false;
          child.stdin.write(raw + "\n");
          return true;
        },
        close: () => { socket.terminate(); child.kill(); },
      });
      active = this.session = session;
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on("line", (line) => this.fromServer(session, line));
      child.stderr.resume();
      child.stdin.on("error", () => this.disconnect(session));
      child.once("error", () => this.disconnect(session));
      child.once("exit", () => this.disconnect(session));
      for (const raw of queued) this.fromDesktop(session, raw);
    }).catch(() => socket.close(1011, "App Server failed to start")).finally(() => { this.accepting = false; });
  }

  private accepting = false;

  private newSession(transport: DesktopTransport): DesktopSession {
    return {
      transport, ready: false, sandboxSetup: null, pending: new Map(), frontendCalls: new Map(),
      requests: new Map(), answered: new Set(), threads: new Map(), historyReads: new Map(), historyCursors: new Map(),
      accepted: new Map(),
    };
  }

  private acceptNative(socket: WebSocket): void {
    if (this.session || this.accepting) { socket.close(1013, "Desktop already connected"); return; }
    const send = (raw: string) => {
      if (socket.readyState !== socket.OPEN || socket.bufferedAmount > MAX_BYTES) return false;
      socket.send(raw);
      return true;
    };
    const session = this.newSession({
      forward: () => {},
      write: send,
      close: () => socket.terminate(),
      answer: async (raw) => { await this.call(session, { raw }, true); },
    });
    this.session = session;
    let greeted = false;
    const timeout = setTimeout(() => this.disconnect(session), 5_000);
    let responsive = true;
    socket.on("pong", () => { responsive = true; });
    const heartbeat = setInterval(() => {
      if (!responsive) { this.disconnect(session); return; }
      responsive = false;
      socket.ping();
    }, 5_000);
    socket.once("close", () => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      this.disconnect(session);
    });
    socket.on("error", () => this.disconnect(session));
    socket.on("message", (payload, binary) => {
      const packet = binary ? null : parse(payload.toString());
      if (!packet) { this.disconnect(session); return; }
      if (!greeted && packet.kind === "hello") {
        greeted = true;
        clearTimeout(timeout);
        if (packet.ready === true) void this.restoreNative(session, packet).catch(() => this.disconnect(session));
        return;
      }
      if (!greeted) { this.disconnect(session); return; }
      if (packet.kind === "ready" && !session.ready) {
        void this.restoreNative(session, packet).catch(() => this.disconnect(session));
      } else if (packet.kind === "desktop" && typeof packet.raw === "string") {
        this.fromDesktop(session, packet.raw, true);
      } else if (packet.kind === "server" && typeof packet.raw === "string") {
        this.fromServer(session, packet.raw);
      } else if (packet.kind === "answer" && typeof packet.receipt === "string") {
        this.settle(session, packet.receipt, packet.accepted === true, {});
      }
    });
  }

  private async restoreNative(session: DesktopSession, state: Json): Promise<void> {
    session.ready = true;
    if (state.sandboxSetup === "complete" || state.sandboxSetup === "failed") {
      session.sandboxSetup = state.sandboxSetup;
    }
    const threads = Array.isArray(state.threads) ? state.threads : [];
    for (const id of threads) {
      if (typeof id === "string") session.threads.set(id, { id });
    }
    for (const approval of array(state.approvals)) this.fromServer(session, JSON.stringify(approval));
    this.events.emit("connection");
    // A rollout can be hundreds of MB. Restore ownership and approvals first,
    // then fetch only metadata, without replaying writes or blocking the link.
    const ids = [...session.threads.keys()];
    for (let offset = 0; offset < ids.length && this.session === session; offset += 2) {
      await Promise.allSettled(ids.slice(offset, offset + 2).map(async (threadId) => {
        const before = session.threads.get(threadId);
        if (!before) return;
        const result = await this.request("thread/read", { threadId, includeTurns: false });
        const thread = record(result.thread);
        if (thread?.id !== threadId || this.session !== session || session.threads.get(threadId) !== before) return;
        this.ingestThread(session, thread);
        await this.restoreActiveTurn(session, threadId, thread);
      }));
    }
  }

  private async restoreActiveTurn(session: DesktopSession, threadId: string, thread: Json): Promise<void> {
    if (record(thread.status)?.type !== "active" || array(thread.turns).length) return;
    const latest = await this.call(session, { method: "thread/turns/list", params: {
      threadId, limit: 1, itemsView: "notLoaded", sortDirection: "desc",
    } });
    const current = session.threads.get(threadId);
    const turn = array(latest.data)[0];
    if (this.session !== session || !current || !turn || record(current.threadRuntimeStatus)?.type !== "active") return;
    const turns = array(current.turns);
    const index = turns.findIndex(entry => entry.id === turn.id);
    if (index >= 0) turns[index] = { ...turn, ...turns[index] };
    else if (!turns.some(entry => entry.status === "inProgress")) turns.push(turn);
    this.ingestThread(session, { id: threadId, turns });
  }

  private fromDesktop(session: DesktopSession, raw: string, observed = false): void {
    if (this.session !== session) return;
    const msg = parse(raw);
    if (!msg) { if (!observed) this.disconnect(session); return; }
    const id = rpcId(msg.id);
    const method = typeof msg.method === "string" ? msg.method : null;
    if (method && id != null && (!observed || method !== "initialize")) {
      if (typeof id === "string" && id.startsWith(RESERVED_PREFIX)) { this.disconnect(session); return; }
      if (session.frontendCalls.size >= 256) { this.disconnect(session); return; }
      session.frontendCalls.set(id, method);
    }
    if (!method && id != null && !this.takeRequest(session, id)) {
      // The phone may already have answered this request using the same server connection.
      if (session.answered.has(id)) return;
    }
    if (!observed) this.write(session, raw);
  }

  private fromServer(session: DesktopSession, raw: string): void {
    if (this.session !== session) return;
    if (Buffer.byteLength(raw) > MAX_BYTES) {
      this.disconnect(session);
      return;
    }
    const msg = parse(raw);
    if (!msg) return;
    const id = rpcId(msg.id);
    const method = typeof msg.method === "string" ? msg.method : null;
    if (!method && typeof id === "string" && id.startsWith(RESERVED_PREFIX)) {
      this.settle(session, id, !msg.error, record(msg.result) ?? {}, record(msg.error)?.code);
      return;
    }
    session.transport.forward(raw);
    if (id != null && method) {
      session.answered.delete(id);
      if (APPROVALS.has(method)) {
        const threadId = record(msg.params)?.threadId;
        if (typeof threadId === "string" && session.threads.has(threadId)) {
          session.requests.set(id, msg);
          this.publish(session, threadId);
        }
      }
      return;
    }
    if (id != null) {
      const requestMethod = session.frontendCalls.get(id);
      session.frontendCalls.delete(id);
      if (requestMethod === "initialize" && msg.result && !msg.error && !session.ready) {
        session.ready = true;
        this.events.emit("connection");
      }
      if (requestMethod === "thread/start" || requestMethod === "thread/resume" || requestMethod === "thread/fork") {
        const thread = record(record(msg.result)?.thread);
        if (thread) this.ingestThread(session, thread);
      }
      return;
    }
    if (method) this.applyNotification(session, method, record(msg.params) ?? {});
  }

  private applyNotification(session: DesktopSession, method: string, params: Json): void {
    if (method === "windowsSandbox/setupCompleted" && typeof params.success === "boolean") {
      session.sandboxSetup = params.success ? "complete" : "failed";
      if (!params.success) console.warn("Codex Desktop reported incomplete Windows Sandbox setup.");
      return;
    }
    if (method === "thread/started") {
      const thread = record(params.thread);
      if (thread) this.ingestThread(session, thread);
      return;
    }
    const threadId = params.threadId;
    if (typeof threadId !== "string") return;
    if (method === "serverRequest/resolved") {
      const id = rpcId(params.requestId);
      if (id != null) this.takeRequest(session, id);
      return;
    }
    if (method === "thread/closed") {
      session.threads.delete(threadId);
      session.accepted.delete(threadId);
      session.historyCursors.delete(threadId);
      for (const [id, request] of session.requests) {
        if (record(request.params)?.threadId === threadId) session.requests.delete(id);
      }
      this.store.removeLiveThread(threadId);
      return;
    }
    const previous = session.threads.get(threadId);
    if (!previous) return;
    const completed = method === "turn/completed" ? record(params.turn) : null;
    const last = completed ? array(previous.turns).at(-1) : null;
    const thread = { ...previous };
    if (method === "thread/status/changed") thread.threadRuntimeStatus = params.status;
    else if (method === "thread/name/updated") thread.title = params.threadName ?? params.name;
    else if (!applyTurnNotification(thread, method, params)) return;
    session.threads.set(threadId, thread);
    this.publish(session, threadId);
    if (completed && last?.status === "inProgress" && last.id === completed.id) {
      this.advanceQueue(session, threadId, completed.status);
    }
  }

  private ingestThread(session: DesktopSession, raw: Json, replaceTurns = false): void {
    if (this.session !== session || typeof raw.id !== "string") return;
    const previous = session.threads.get(raw.id);
    if (!previous || !this.store.getQueue(raw.id)) this.store.applyQueueSnapshot(raw.id, []);
    const turns = replaceTurns || array(raw.turns).length > 0 ? array(raw.turns) : array(previous?.turns);
    session.threads.set(raw.id, {
      ...previous, ...raw, title: raw.name ?? previous?.title ?? raw.preview,
      threadRuntimeStatus: record(raw.status) ?? previous?.threadRuntimeStatus, turns,
    });
    this.publish(session, raw.id);
  }

  private publish(session: DesktopSession, threadId: string): void {
    const thread = session.threads.get(threadId);
    if (!thread) return;
    const requests = [...session.requests.values()].filter((value) => record(value.params)?.threadId === threadId);
    const accepted = session.accepted.get(threadId);
    const state = { ...thread, requests, ...(accepted ? {
      turns: array(thread.turns).map(turn => withAcceptedInputs(turn, accepted.get(String(turn.id)))),
    } : {}) };
    const current = this.store.readThread(threadId);
    if (current && isDeepStrictEqual(current.state, state)) return;
    this.store.publishAppServerSnapshot(threadId, state);
  }

  private requireSession(): DesktopSession {
    if (!this.session?.ready) throw new Error("desktop-app-server-unavailable");
    return this.session;
  }

  private activeTurn(threadId: string): string {
    const turn = array(this.requireSession().threads.get(threadId)?.turns).reverse()
      .find((turn) => turn.status === "inProgress");
    if (typeof turn?.id !== "string") throw new Error("turn-not-active");
    return turn.id;
  }

  private request(method: string, params: Json): Promise<Json> {
    return this.call(this.requireSession(), { method, params });
  }

  private call(session: DesktopSession, payload: Json, receipt = false): Promise<Json> {
    const id = RESERVED_PREFIX + randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error("desktop-app-server-timeout"));
      }, 10_000);
      session.pending.set(id, { resolve, reject, timer });
      const packet = receipt ? { ...payload, receipt: id } : { ...payload, id };
      if (!this.write(session, JSON.stringify(packet))) {
        clearTimeout(timer);
        session.pending.delete(id);
        reject(new Error("desktop-app-server-unavailable"));
      }
    });
  }

  private settle(session: DesktopSession, id: string, accepted: boolean, value: Json, code?: unknown): void {
    const pending = session.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    session.pending.delete(id);
    if (accepted) pending.resolve(value);
    else pending.reject(new Error(code === -32601 ? "desktop-method-not-found" : "desktop-app-server-request-failed"));
  }

  private async answer(session: DesktopSession, id: RpcId, result: Json): Promise<void> {
    if (session.transport.answer) {
      await session.transport.answer(JSON.stringify({ id, result }));
      this.takeRequest(session, id);
      return;
    }
    if (!this.takeRequest(session, id)) throw new Error("approval-already-resolved");
    if (!this.write(session, JSON.stringify({ id, result }))) {
      throw new Error("desktop-app-server-unavailable");
    }
  }

  private takeRequest(session: DesktopSession, id: RpcId): boolean {
    const request = session.requests.get(id);
    if (!request) return false;
    session.requests.delete(id);
    session.answered.add(id);
    if (session.answered.size > 256) session.answered.delete(session.answered.values().next().value!);
    this.publish(session, record(request.params)?.threadId as string);
    return true;
  }

  private write(session: DesktopSession, raw: string): boolean {
    if (this.session !== session || !session.transport.write(raw)) {
      this.disconnect(session);
      return false;
    }
    return true;
  }

  private disconnect(session: DesktopSession): void {
    if (this.session !== session) return;
    this.session = null;
    session.transport.close();
    for (const { reject, timer } of session.pending.values()) {
      clearTimeout(timer);
      reject(new Error("desktop-app-server-unavailable"));
    }
    for (const id of session.threads.keys()) this.store.removeLiveThread(id);
    this.events.emit("connection");
  }
}

// Project into a copy so a late item/completed, turn snapshot or history page
// can replace an echo without changing its public ID or duplicating the input.
function withAcceptedInputs(turn: Json, messages?: AcceptedInput[]): Json {
  if (!messages?.length) return turn;
  const items = array(turn.items);
  let nextPosition = 0;
  for (const message of messages) {
    // History pages may have been prepended since submission.
    const anchor = message.afterId ? items.findIndex(item => item.id === message.afterId) : -1;
    const position = Math.max(nextPosition, anchor >= 0 ? anchor + 1 : message.position);
    let index = items.findIndex(item => item.type === "userMessage" &&
      (item.clientId === message.clientId || (message.serverId && item.id === message.serverId)));
    if (index < 0 && !message.serverId) {
      // Older servers omit clientId. Only match an unclaimed occurrence in
      // this turn, after the items that existed when the input was sent.
      index = items.findIndex((item, i) => i >= position &&
        item.type === "userMessage" && !item.clientId && sameInput(item.content, message.content));
    }
    const official = index >= 0 ? items.splice(index, 1)[0] : undefined;
    if (typeof official?.id === "string") message.serverId = official.id;
    const insertAt = index >= 0 && index < position ? Math.max(nextPosition, index) : position;
    items.splice(insertAt, 0, {
      type: "userMessage", content: message.content, ...official,
      id: "remote-user-" + message.clientId, clientId: message.clientId,
    });
    nextPosition = insertAt + 1;
  }
  return { ...turn, items };
}

function sameInput(content: unknown, sent: Json[]): boolean {
  const parts = array(content);
  return parts.length === sent.length && parts.every((part, i) =>
    part.type === sent[i]?.type && part.text === sent[i]?.text && part.path === sent[i]?.path);
}

function mergeHistory(newestFirst: Json[], live: Json[]): Json[] {
  const history = new Map<string, Json[]>();
  for (const row of newestFirst.reverse()) {
    const item = record(row.item);
    if (!item || typeof row.turnId !== "string") continue;
    const items = history.get(row.turnId) ?? [];
    items.push(item);
    history.set(row.turnId, items);
  }
  // Live notifications may have updated the same item while the read was pending.
  const merged = live.map((turn) => {
    if (typeof turn.id !== "string") return turn;
    const older = history.get(turn.id);
    if (!older) return turn;
    history.delete(turn.id);
    const items = array(turn.items);
    const ids = new Set(items.map(item => item.id));
    return { ...turn, items: [...older.filter(item => !ids.has(item.id)), ...items] };
  });
  return [...Array.from(history, ([id, items]) => ({ id, items })), ...merged];
}

function spawnLocalServer(executable: string): ChildProcessWithoutNullStreams {
  return spawn(executable, ["app-server", "--listen", "stdio://"], { windowsHide: true });
}

function record(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
}

function parse(value: string): Json | null {
  try { return record(JSON.parse(value)); } catch { return null; }
}

function rpcId(value: unknown): RpcId | null {
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function array(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter((value): value is Json => record(value) !== null) : [];
}

function findRequest(session: DesktopSession, id: string, threadId: string): Json | undefined {
  return [...session.requests].find(([rpc, request]) =>
    String(rpc) === id && record(request.params)?.threadId === threadId)?.[1];
}

function success(): IpcFrame {
  return { type: "response", resultType: "success" };
}

function turnInput(text: string, options: TurnMessageOptions): Json[] {
  const files = options.attachments ?? [];
  const fileRefs = files.filter(({ kind }) => kind === "file")
    .map(({ label, fsPath }) => "- " + label + ": " + fsPath);
  const prompt = fileRefs.length ? [text, "Attached files:", ...fileRefs].filter(Boolean).join("\n") : text;
  return [
    ...(prompt ? [{ type: "text", text: prompt, text_elements: [] }] : []),
    ...files.filter(({ kind }) => kind === "image").map(({ fsPath }) => ({ type: "localImage", path: fsPath })),
  ];
}

function applyTurnNotification(thread: Json, method: string, params: Json): boolean {
  const turns = array(thread.turns);
  const eventTurn = record(params.turn);
  if ((method === "turn/started" || method === "turn/completed") && eventTurn?.id) {
    const index = turns.findIndex((turn) => turn.id === eventTurn.id);
    if (index < 0) turns.push(eventTurn);
    else turns[index] = {
      ...turns[index], ...eventTurn,
      items: array(eventTurn.items).length ? eventTurn.items : turns[index]?.items,
    };
    thread.turns = turns;
    return true;
  }
  const turnIndex = turns.findIndex((entry) => entry.id === params.turnId);
  if (turnIndex < 0) return false;
  const turn = { ...turns[turnIndex] };
  turns[turnIndex] = turn;
  thread.turns = turns;
  if (method === "turn/diff/updated") { turn.diff = params.diff; return true; }
  const items = array(turn.items);
  const eventItem = record(params.item);
  if ((method === "item/started" || method === "item/completed") && eventItem?.id) {
    const index = items.findIndex((item) => item.id === eventItem.id);
    if (index < 0) items.push(eventItem);
    else items[index] = eventItem;
    turn.items = items;
    return true;
  }
  const itemIndex = items.findIndex((entry) => entry.id === params.itemId);
  const item = items[itemIndex];
  if (!item || typeof params.delta !== "string") return false;
  const field = method === "item/agentMessage/delta" || method === "item/plan/delta" ? "text"
    : method === "item/commandExecution/outputDelta" ? "aggregatedOutput" : null;
  if (!field) return false;
  items[itemIndex] = { ...item, [field]: (typeof item[field] === "string" ? item[field] : "") + params.delta };
  turn.items = items;
  return true;
}
