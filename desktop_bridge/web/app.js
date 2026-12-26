import { api, pair, restore, forget, upload } from "./api.js";
import { activateHistory, readLatest } from "./history.js";
import { $, action, button, node, notice, report, sheet, timeline, clearMedia, approvalDialog } from "./view.js";

const host = location.hostname.split(".")[0];
const taskPath = id => "/tasks/" + encodeURIComponent(id);
const uuid = () => crypto.randomUUID();
let current, pending = false, tasks = [], approvals = [], projects = [], cursor, query = "";
let generation = 0, lastPulse, lastSync = 0, polling = false, started = false, syncing;
let capabilities = {};
const drafts = new Map();

function status(online, text) {
  $("status").classList.toggle("online", online);
  $("status").textContent = host + " · " + text;
}

function renderHome() {
  $("search").hidden = pending;
  $("recent").classList.toggle("selected", !pending);
  $("pending").classList.toggle("selected", pending);
  $("more").hidden = pending || !cursor;
  const rows = pending ? approvals.map(item => {
    const row = button("", () => approvalDialog(item, refresh), "row");
    const title = tasks.find(t => t.threadId === item.threadId)?.title || item.threadId;
    row.append(node("strong", title), node("small", item.method.endsWith("requestUserInput") ? "需要回答" : "等待审批"));
    return row;
  }) : tasks.map(t => {
    const active = t.status === "active";
    const row = button("", () => openTask(t), active ? "row active" : "row");
    const project = projects.find(p => p.id === t.projectId)?.name || t.cwdGroupLabel;
    const time = t.updatedAt && new Date(t.updatedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const label = t.pendingApprovals ? "待处理" : active ? "运行中" : t.status === "failed" ? "失败" : "";
    row.append(node("strong", t.title), node("small", [label, project, time].filter(Boolean).join(" · ")));
    return row;
  });
  $("list").replaceChildren(...(rows.length ? rows : [node("p", pending ? "暂无待处理事项" : "没有找到任务", "empty")]));
}

async function loadTasks(more = false, keep = false) {
  const request = generation;
  const params = new URLSearchParams({ limit: "40" });
  if (query) params.set("searchTerm", query);
  if (more && cursor) params.set("cursor", cursor);
  const page = await api("/tasks?" + params);
  if (request !== generation || current) return;
  const all = more ? [...tasks, ...page.tasks] : keep ? [...page.tasks, ...tasks] : page.tasks;
  const unique = new Map();
  for (const t of all) if (!unique.has(t.threadId)) unique.set(t.threadId, t);
  tasks = [...unique.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  projects = page.projects ?? [];
  if (!keep || !cursor) cursor = page.nextCursor;
  renderHome();
}

function controls(c) {
  const turn = c.task.activeTurnId;
  $("send").textContent = turn ? "引导" : "发送";
  $("settings").textContent = [c.task.settings?.model, c.task.settings?.effort].filter(Boolean).join(" · ") || "模型";
  $("stop").hidden = !turn;
  const paused = c.queue?.messages.some(m => m.paused);
  const steering = c.queue?.messages.some(m => m.steering);
  $("enqueue").hidden = !turn || !c.queue || paused || !!c.draft.files.length;
  $("attach").hidden = !capabilities.attachments?.enabled;
  $("files").replaceChildren(...c.draft.files.map(file => button(file.name + " ×", async () => {
    await api("/attachments/" + encodeURIComponent(file.attachmentId), "DELETE");
    c.draft.files = c.draft.files.filter(other => other !== file);
    if (current === c) controls(c);
  })));
  $("queue").replaceChildren(...(c.queue?.messages || []).map(m => {
    const row = node("div", "", "queued-message");
    const path = c.path + "/queue/" + encodeURIComponent(m.id);
    const expectedQueueHash = c.queue.hash;
    row.append(node("span", (paused ? "已暂停 · " : "") + m.text));
    if (turn && capabilities.queueSteer && !paused) {
      row.append(button(m.steering ? "引导中" : "引导", () => withBusy(c, async () => {
        await api(path + "/steer", "POST", { expectedQueueHash, expectedTurnId: turn, idempotencyKey: uuid() });
        await refresh();
      }), "steer-queued"));
    }
    row.append(button(paused ? "移除" : "取消", async () => {
      if (!confirm("取消这条排队消息？")) return;
      await withBusy(c, async () => {
        await api(path + "?expectedQueueHash=" + encodeURIComponent(expectedQueueHash), "DELETE");
        await refresh();
      });
    }));
    for (const el of row.querySelectorAll("button")) el.disabled = c.busy || !c.ready || steering;
    return row;
  }));
  for (const id of ["send","enqueue","stop","attach","settings","message"]) $(id).disabled = c.busy || !c.ready;
  if (steering) $("enqueue").disabled = true;
}

function renderHistory(c, prepend = false) {
  const box = $("history");
  const distance = box.scrollHeight - box.scrollTop;
  const follow = distance < box.clientHeight + 110;
  const open = Array.from(box.querySelectorAll("details"), d => d.open);
  const items = new Map();
  for (const item of [...c.older, ...c.task.items]) items.set(JSON.stringify([item.turnId, item.id]), item);
  box.replaceChildren();
  if (c.cursor) box.append(button("加载更早的消息", async () => {
    const { task } = await api(c.path + "?historyLimit=50&historyCursor=" + encodeURIComponent(c.cursor));
    if (current !== c) return;
    c.cursor = task.historyCursor;
    c.older = [...task.items, ...c.older];
    renderHistory(c, true);
  }));
  box.append(timeline(items.values(), c.path));
  if (!prepend) box.querySelectorAll("details").forEach((el, i) => { el.open = !!open[i]; });
  if (!items.size) box.append(node("p", "暂无消息", "empty"));
  if (prepend) box.scrollTop = box.scrollHeight - distance;
  else if (follow) box.scrollTop = box.scrollHeight;
}

async function detail(c, sync = false) {
  if (c.loadingHistory) return c.loadingHistory;
  if (!sync && c.waiting) {
    const request = c.request;
    const { task } = await api(c.path + "?historyLimit=50&liveOnly=1");
    if (current === c && c.request === request && task?.revision > 0) await showLive(c, task);
    return;
  }
  const cold = sync && !c.ready && (c.loaded || c.task.ownerAvailable === false);
  const load = cold ? activate(c) : loadDetail(c, sync).then(async () => {
    if (sync && current === c && !c.ready) await activate(c);
  });
  if (!sync) return load;
  c.loadingHistory = load;
  try { await load; }
  finally { c.loadingHistory = null; }
}

async function loadDetail(c, sync) {
  const request = ++c.request;
  const [{ task, incomplete }, queue] = await Promise.all([
    readLatest(api, c.path, sync),
    capabilities.queue ? api(c.path + "/queue").then(r => r.queue).catch(() => null) : null,
  ]);
  if (current !== c || c.request !== request) return;
  if (incomplete) notice("历史同步未完成，点右上角刷新重试。");
  applyDetail(c, task, queue, sync);
}

function applyDetail(c, task, queue, sync) {
  const changed = sync || !c.loaded || task.revision !== c.task.revision || task.items.length !== c.task.items.length;
  if (!c.older.length) c.cursor = task.historyCursor;
  else if (changed) {
    // Preserve rows that moved out of the latest page while following a long turn.
    c.older.push(...c.task.items.filter(old => !task.items.some(i => i.id === old.id && i.turnId === old.turnId)));
  }
  c.task = task;
  c.queue = queue;
  c.loaded = true;
  c.ready = task.revision > 0;
  if (c.ready && c.waiting) {
    c.waiting = false;
    notice();
  }
  $("title").textContent = task.title;
  if (changed) renderHistory(c);
  controls(c);
}

async function openTask(task) {
  generation++;
  const draft = drafts.get(task.threadId) || { text: "", files: [] };
  drafts.set(task.threadId, draft);
  const c = current = { task, draft, path: taskPath(task.threadId), older: [], request: 0, ready: false };
  $("title").textContent = task.title;
  $("menu").classList.toggle("badge", !!approvals.length);
  $("home").hidden = true;
  $("back").hidden = $("chat").hidden = false;
  $("message").value = draft.text;
  $("history").replaceChildren(node("p", "正在载入对话…", "empty"));
  controls(c);
  await detail(c, true);
}

async function activate(c) {
  c.waiting = true;
  notice("正在请求电脑载入对话…");
  let preview;
  const loadPreview = () => {
    if (!c.loaded && !preview) preview = loadDetail(c, false).catch(() => {
      if (current === c && !c.loaded) $("history").replaceChildren(node("p", "未能读取历史，点右上角刷新重试。", "empty"));
    });
  };
  try {
    const task = await activateHistory(api, c.path, () => current === c && !c.ready, undefined, loadPreview);
    if (!task || current !== c) return;
    await showLive(c, task);
  } catch (error) {
    if (current !== c || c.ready) return;
    loadPreview();
    const reason = error.message === "task-activation-unavailable" || error.message === "desktop-app-server-unavailable"
      ? "请确认电脑端管理器显示“已连接 · App Server”。"
      : error.message.startsWith("task-owner-handoff-timeout") || error.message === "task-not-live"
      ? "电脑尚未完成对话载入。"
      : error.message === "task-detail-not-found" ? "电脑端找不到这条对话。" : "尚未接入这条对话。";
    notice(reason + "当前只读，点右上角刷新可重新载入。");
  }
}

async function showLive(c, task) {
  const request = ++c.request; // Discard a late archive read.
  applyDetail(c, task, c.queue, true);
  if (!capabilities.queue) return;
  const queue = await api(c.path + "/queue").then(r => r.queue).catch(() => null);
  if (current !== c || c.request !== request) return;
  c.queue = queue;
  controls(c);
}

async function home(showPending = false) {
  generation++;
  current = null;
  pending = showPending;
  clearMedia();
  $("chat").hidden = $("back").hidden = true;
  $("history").replaceChildren();
  $("home").hidden = false;
  $("menu").classList.remove("badge");
  $("title").textContent = "Codex Remote";
  renderHome();
  await refresh();
}

async function refresh(syncHistory = false) {
  const version = generation;
  const c = current;
  const sync = Promise.all([
    api("/approvals").then(result => {
      approvals = result.approvals;
      $("pending").textContent = "待处理" + (approvals.length ? " " + approvals.length : "");
      if (!current && pending) renderHome();
      if (current) $("menu").classList.toggle("badge", !!approvals.length);
    }),
    c ? detail(c, syncHistory) : pending ? null : loadTasks(false, true),
  ]);
  syncing = sync;
  try {
    await sync;
    if (version === generation) lastSync = Date.now();
  } finally { if (syncing === sync) syncing = null; }
}

async function poll() {
  if (document.hidden || polling || !started || syncing) return;
  polling = true;
  try {
    const pulse = await api("/pulse");
    status(pulse.ipc === "connected", pulse.ipc === "connected" ? "已连接" : "等待桌面连接");
    if (!lastPulse) notice();
    const key = pulse.ipc + ":" + pulse.sequence;
    const age = Date.now() - lastSync;
    if (age > 15000 || (key !== lastPulse && (current || pending || age > 4000))) {
      if (!lastPulse || age > 15000) capabilities = (await api("/capabilities")).capabilities;
      const reconnect = !lastPulse || lastPulse.split(":")[0] !== pulse.ipc ||
        Number(lastPulse.split(":")[1]) > pulse.sequence;
      await refresh(reconnect);
      lastPulse = key;
    }
  } catch (error) {
    status(false, "正在重连…");
    report(error);
    lastPulse = null;
  } finally { polling = false; }
}

async function start() {
  $("pair").hidden = true;
  $("remote").hidden = false;
  $("list").replaceChildren(node("p", "正在载入任务…", "empty"));
  started = true;
  await poll();
}

function field(body, label, element) {
  const title = node("label", label);
  title.append(element);
  body.append(title);
  return element;
}

async function modelDialog(c) {
  const body = sheet(c ? "模型与推理强度" : "新建任务");
  const loading = node("p", "正在读取电脑端模型…");
  body.append(loading);
  const models = (await api("/models?refresh=1")).models.filter(m => !m.hidden);
  if (!loading.isConnected || !$("sheet").open) return;
  loading.remove();
  if (!models.length) throw new Error("电脑没有返回可用模型");
  const project = node("select");
  if (!c) {
    project.add(new Option("快速任务", ""));
    const dirs = new Map();
    for (const p of projects) if (p.cwd) dirs.set(p.cwd, p.name);
    for (const t of tasks) if (t.cwd && !dirs.has(t.cwd)) dirs.set(t.cwd, t.cwdGroupLabel || t.cwd);
    for (const [cwd, label] of dirs) project.add(new Option(label, cwd));
    field(body, "项目", project);
  }
  const model = field(body, "模型", node("select"));
  const effort = field(body, "推理强度", node("select"));
  const selected = c?.task.settings;
  for (const m of models) model.add(new Option(m.displayName || m.id, m.id));
  const preferred = models.find(m => m.id === selected?.model || (selected?.model && m.model === selected.model));
  model.value = (preferred || models.find(m => m.isDefault) || models[0]).id;
  model.onchange = () => {
    const m = models.find(m => m.id === model.value);
    const values = m.supportedReasoningEfforts?.map(v => v.reasoningEffort || v) || [];
    if (!values.length) values.push(m.defaultReasoningEffort || "medium");
    effort.replaceChildren(...values.map(v => new Option(v, v)));
    const value = m === preferred && selected?.effort || m.defaultReasoningEffort;
    if (values.includes(value)) effort.value = value;
  };
  model.onchange();
  const prompt = node("textarea");
  prompt.rows = 5;
  if (!c) field(body, "任务要求", prompt);
  const idempotencyKey = uuid();
  body.append(button(c ? "保存设置" : "创建并发送", async () => {
    if (c) {
      await api(c.path + "/settings", "PATCH", { model: model.value, effort: effort.value });
      $("sheet").close();
      await refresh();
      notice("已更新模型设置");
    } else {
      if (!prompt.value.trim()) throw new Error("请输入任务要求");
      const result = await api("/tasks", "POST", {
        mode: project.value ? "project" : "quick", cwd: project.value,
        prompt: prompt.value.trim(), model: model.value, reasoningEffort: effort.value, idempotencyKey,
      });
      $("sheet").close();
      if (!result.promptAccepted) drafts.set(result.threadId, { text: prompt.value, files: [] });
      await openTask({ threadId: result.threadId, title: "新任务" });
      if (!result.promptAccepted) notice("已创建任务，首条消息未发出，已保留在输入框。");
    }
  }, "primary"));
}
async function withBusy(c, handler) {
  if (c.busy || !c.ready) return;
  c.busy = true;
  controls(c);
  try { await handler(); }
  finally {
    c.busy = false;
    if (current === c) controls(c);
  }
}

async function send(queue = false) {
  const c = current;
  if (!c.draft.text.trim() && !c.draft.files.length) return;
  const turn = c.task.activeTurnId;
  await withBusy(c, async () => {
    const payload = {
      text: c.draft.text, attachmentIds: c.draft.files.map(f => f.attachmentId),
      delivery: queue ? "queue" : turn ? "steer" : "start",
      expectedTurnId: turn, expectedQueueHash: queue ? c.queue.hash : undefined,
    };
    const key = JSON.stringify(payload);
    if (key !== c.draft.key) Object.assign(c.draft, { key, idempotencyKey: uuid() });
    await api(c.path + "/messages", "POST", { ...payload, idempotencyKey: c.draft.idempotencyKey });
    Object.assign(c.draft, { files: [], text: "", key: null });
    if (c !== current) return;
    $("message").value = "";
    $("history").scrollTop = $("history").scrollHeight;
    await refresh();
  });
}

function menu() {
  const body = sheet("更多");
  body.append(node("small", location.host));
  const c = current;
  if (c) {
    body.append(button("待处理 · " + approvals.length, () => {
      $("sheet").close();
      return home(true);
    }));
    body.append(button("查看代码差异", async () => {
      const { diff } = await api(c.path + "/diff");
      const view = sheet("代码差异");
      for (const file of diff.files) view.append(node("strong", file.path), node("pre", file.unifiedDiff || file.kind));
      if (!diff.files.length) for (const turn of diff.turns) view.append(node("pre", turn.unifiedDiff));
      if (!view.children.length) view.append(node("p", "暂无代码差异"));
    }));
    body.append(button("请求提交并推送", async () => {
      if (!confirm("让 Codex 检查当前仓库、提交并推送改动？")) return;
      await api(c.path + "/request-push", "POST", { confirmed: true });
      $("sheet").close();
      await refresh();
    }));
  }
  body.append(button("重新载入网页版", () => location.reload()));
  body.append(button("解除本机配对", async () => {
    if (!confirm("解除当前设备授权？下次连接需要新的配对码。")) return;
    await api("/devices/self", "DELETE");
    await forget();
    location.reload();
  }, "danger"));
}

$("pairForm").onsubmit = async event => {
  event.preventDefault();
  const submit = $("pairForm").querySelector("button");
  if (submit.disabled) return;
  submit.disabled = true;
  $("pairError").textContent = "";
  try {
    await pair($("code").value);
    $("code").value = "";
    await start();
  } catch (error) { report(error); }
  finally { submit.disabled = false; }
};
$("search").onsubmit = event => {
  event.preventDefault();
  generation++;
  query = $("query").value.trim();
  $("query").blur();
  cursor = null;
  tasks = [];
  $("list").replaceChildren(node("p", "正在搜索…", "empty"));
  loadTasks().catch(report);
};
$("query").oninput = () => { if (!$("query").value && query) $("search").requestSubmit(); };
$("message").oninput = () => { current.draft.text = $("message").value; };
$("composer").onsubmit = event => { event.preventDefault(); notice(); send().catch(report); };
$("pick").onchange = () => {
  const files = Array.from($("pick").files);
  $("pick").value = "";
  const c = current;
  if (!c) return;
  withBusy(c, async () => {
    if (files.length + c.draft.files.length > 10) throw new Error("一次最多添加 10 个附件");
    for (const file of files) c.draft.files.push(await upload(file));
  }).catch(report);
};
$("close").onclick = () => $("sheet").close();
$("attach").onclick = () => $("pick").click();
action($("menu"), menu);
action($("more"), () => loadTasks(true));
action($("refresh"), () => refresh(true));
action($("recent"), () => home());
action($("pending"), () => home(true));
action($("back"), () => home(pending));
action($("new"), () => modelDialog(null));
action($("settings"), () => modelDialog(current));
action($("enqueue"), () => send(true));
action($("stop"), async () => {
  const c = current;
  if (!confirm("停止当前任务？")) return;
  await api(c.path + "/interrupt", "POST", { expectedTurnId: c.task.activeTurnId });
  await refresh();
});
function resume() {
  if (document.hidden) return;
  lastPulse = null;
  lastSync = 0;
  void poll();
}
document.addEventListener("visibilitychange", resume);
window.addEventListener("online", resume);
// Safari shrinks the visual viewport, but not the layout viewport, for the keyboard.
function resizeForKeyboard() {
  const view = window.visualViewport;
  if (!view || view.scale !== 1) return;
  $("remote").style.height = view.height + "px";
  if (document.activeElement === $("message")) $("message").scrollIntoView({ block: "nearest" });
}
window.visualViewport?.addEventListener("resize", resizeForKeyboard);
resizeForKeyboard();
window.addEventListener("pageshow", resume);
setInterval(poll, 1800);
document.querySelector(".host").textContent = location.host;
if (!window.isSecureContext || !crypto.subtle || !crypto.randomUUID) {
  $("pairError").textContent = "请用新版 Safari 打开 Windows 管理器中的 HTTPS 网址。";
  $("pairForm").querySelector("button").disabled = true;
} else {
  navigator.serviceWorker?.register("/sw.js").catch(() => {});
  restore().then(saved => { if (saved) return start(); }).catch(report);
}
