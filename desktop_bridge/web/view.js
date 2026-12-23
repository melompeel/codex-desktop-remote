import MarkdownIt from "markdown-it";
import { api } from "./api.js";

export const $ = id => document.getElementById(id);
export function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function notice(text = "") {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

const errors = {
  "pairing-code-expired": "配对码已过期，请在电脑上换一个。",
  "pairing-retry-later": "尝试次数过多，请等待一分钟或在电脑上换一个配对码。",
  "attachment-type-mismatch": "不支持该格式，请使用 JPEG、PNG、PDF 或文本文件。",
  "pairing-code-invalid": "配对码不正确，请查看电脑上的最新号码。",
  "request-timestamp-out-of-range": "手机与电脑时间不一致，请开启自动设置时间。",
  "stale-turn-id": "这一轮已经结束，请刷新后再试。",
  "turn-already-active": "任务已开始运行，请刷新后选择引导或排队。",
  "queue-hash-conflict": "队列已更新，请确认后重试。",
  "queue-paused": "队列已暂停，请核对记录并移除待处理消息。",
  "queue-steer-in-progress": "正在引导，请等待队列更新。",
  "queued-message-not-found": "这条消息已离开队列，请核对对话。",
  "turn-not-active": "当前轮次已结束，请核对对话和队列。",
  "unsupported-attachment-media-type": "不支持该格式，请选择常用图片、PDF 或文本文件。",
  "Failed to fetch": "无法连接，请检查 Tailscale 和电脑端。",
  "Load failed": "无法连接，请检查 Tailscale 和电脑端。",
};

export function report(error) {
  const message = errors[error.message] || (error.name === "AbortError" ? "连接超时，请刷新确认操作结果。" : error.message);
  if ($("sheet").open) $("sheetError").textContent = message;
  else if (!$("pair").hidden) $("pairError").textContent = message;
  else notice(message);
}

export function action(button, handler) {
  button.onclick = async event => {
    event.preventDefault();
    button.disabled = true;
    $("sheetError").textContent = "";
    notice();
    try { await handler(); }
    catch (error) { report(error); }
    finally { button.disabled = false; }
  };
  return button;
}

export function button(text, handler, className) {
  const el = node("button", text, className);
  el.type = "button";
  return action(el, handler);
}

export function sheet(title) {
  $("sheetTitle").textContent = title;
  $("sheetError").textContent = "";
  $("content").replaceChildren();
  if (!$("sheet").open) $("sheet").showModal();
  $("sheet").scrollTop = 0;
  return $("content");
}

const markdown = new MarkdownIt({ html: false, breaks: true }).disable("image");
const link = markdown.validateLink;
markdown.validateLink = href => /^https?:\/\//i.test(href) && link(href);
markdown.renderer.rules.link_open = (tokens, index, options, env, self) => {
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, index, options);
};

const media = new Map();
export function clearMedia() {
  for (const url of media.values()) URL.revokeObjectURL(url);
  media.clear();
}

async function download(path, name) {
  const blob = await api(path, "GET", undefined, undefined, true);
  const a = node("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function picture(parent, path, name) {
  const img = node("img");
  img.alt = name;
  parent.append(img);
  if (media.has(path)) img.src = media.get(path);
  else api(path, "GET", undefined, undefined, true).then(blob => {
    if (!img.isConnected) return;
    if (!media.has(path)) media.set(path, URL.createObjectURL(blob));
    img.src = media.get(path);
  }).catch(() => { img.alt = "图片加载失败"; });
  parent.append(button("保存图片", () => download(path, name)));
}

export function timeline(items, base) {
  const fragment = document.createDocumentFragment();
  let details;
  for (const item of items) {
    if (["status", "command", "file", "plan"].includes(item.kind)) {
      if (!details) {
        details = node("details");
        details.append(node("summary", "查看执行过程"));
        fragment.append(details);
      }
      details.append(node("pre", item.text));
      continue;
    }
    details = null;
    const article = node("article", "", item.kind.startsWith("user") ? "user" : "assistant");
    if (item.kind === "assistant") article.innerHTML = markdown.render(item.text);
    else article.textContent = item.text;
    if (item.media) picture(article, base + "/media/" + encodeURIComponent(item.media.mediaId), item.media.name);
    for (const file of item.resources ?? []) {
      article.append(button("下载 " + file.name, () => download(base + "/resources/" + encodeURIComponent(file.resourceId), file.name)));
    }
    fragment.append(article);
  }
  return fragment;
}

export function approvalDialog(item, done) {
  const params = item.payload.params ?? item.payload;
  const path = encodeURIComponent(item.requestId);
  const input = item.method === "item/tool/requestUserInput";
  const body = sheet(input ? "回答问题" : "权限审批");
  body.append(node("small", item.threadId));
  let busy = false;
  function submit(text, route, payload, cls) {
    body.append(button(text, async () => {
      if (busy) return;
      busy = true;
      try {
        await api(route + path, "POST", payload());
        $("sheet").close();
        await done();
      } finally { busy = false; }
    }, cls));
  }
  if (!input) {
    body.append(node("p", item.method), node("pre", JSON.stringify(params, null, 2)));
    submit("允许本次", "/approvals/", () => ({ decision: "accept" }), "primary");
    submit("拒绝", "/approvals/", () => ({ decision: "decline" }), "danger");
    return;
  }
  const questions = params.questions;
  if (!questions?.length || questions.some(q => q.isSecret || q.secret)) {
    body.append(node("p", "请在电脑上处理这项请求。"));
    return;
  }
  const fields = questions.map(q => {
    body.append(node("label", q.question || q.header));
    const answer = node("textarea");
    answer.rows = 2;
    answer.placeholder = "输入回答";
    for (const option of q.options || []) {
      body.append(button([option.label, option.description].filter(Boolean).join(" · "), () => {
        answer.value = option.label;
      }));
    }
    body.append(answer);
    return [q.id, answer];
  });
  submit("提交回答", "/user-input/", () => {
    const answers = Object.fromEntries(fields.map(([id, field]) => {
      if (!field.value.trim()) throw new Error("请回答所有问题");
      return [id, { answers: [field.value.trim()] }];
    }));
    return { response: { answers } };
  }, "primary");
}
