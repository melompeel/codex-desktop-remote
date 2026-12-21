const utf8 = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
let token;

// Keep the credential and its non-exportable wrapping key scoped to this computer's origin.
async function credential(action) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("codex-remote", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("pairing");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("pairing", "readwrite");
      const req = action(tx.objectStore("pairing"));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function restore() {
  const saved = await credential(s => s.get("device"));
  if (!saved) return false;
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: saved.iv }, saved.key, saved.data);
  token = new TextDecoder().decode(bytes);
  return true;
}

export async function pair(code) {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const result = await api("/pair", "POST", { code, kind: "web", name: /iPhone/.test(navigator.userAgent) ? "iPhone" : "Codex Web" });
  token = result.token;
  try {
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, utf8.encode(token));
    await credential(s => s.put({ key, iv, data }, "device"));
  } catch (error) {
    await api("/devices/self", "DELETE").catch(() => {});
    token = null;
    throw error;
  }
}

export async function forget() {
  token = null;
  await credential(s => s.delete("device"));
}

export async function api(path, method = "GET", data, mime, binary = false) {
  const url = new URL("/v1" + path, location.origin);
  const headers = {};
  const body = mime ? data : JSON.stringify(data);
  if (body !== undefined) headers["Content-Type"] = mime || "application/json";
  if (path !== "/pair") {
    if (!token) throw new Error("请重新配对");
    const timestamp = String(Math.floor(Date.now() / 1000));
    const id = crypto.randomUUID();
    const hash = hex(await crypto.subtle.digest("SHA-256", mime ? body : utf8.encode(body ?? "")));
    const input = [method, url.pathname + url.search, timestamp, id, hash].join("\n");
    const key = await crypto.subtle.importKey("raw", utf8.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    headers.Authorization = "Bearer " + token;
    headers["X-Request-Id"] = id;
    headers["X-Timestamp"] = timestamp;
    headers["X-Signature"] = hex(await crypto.subtle.sign("HMAC", key, utf8.encode(input)));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), method === "GET" && !binary ? 20000 : 90000);
  try {
    const res = await fetch(url, { method, headers, body, signal: controller.signal, cache: "no-store", redirect: "error", credentials: "omit" });
    if (!res.ok) {
      const { error } = await res.json().catch(() => ({}));
      if (error === "unauthorized" && token) {
        await forget();
        location.reload();
      }
      throw new Error(error || "HTTP " + res.status);
    }
    return await (binary ? res.blob() : res.json());
  } finally { clearTimeout(timer); }
}

export async function upload(file) {
  if (file.size > 10 * 1024 * 1024) throw new Error("单个附件不能超过 10 MB");
  if (/\.hei[cf]$/i.test(file.name)) {
    const image = new Image();
    image.src = URL.createObjectURL(file);
    try {
      await image.decode();
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 3072 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.9));
      if (!jpeg) throw new Error();
      file = new File([jpeg], file.name.replace(/\.hei[cf]$/i, ".jpg"), { type: "image/jpeg" });
    } catch { throw new Error("无法读取 HEIC 照片，请选择 JPEG 或 PNG。"); }
    finally { URL.revokeObjectURL(image.src); }
  }
  const ext = file.name.split(".").pop().toLowerCase();
  const mimeType = ({
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    json: "application/json", md: "text/markdown", pdf: "application/pdf", csv: "text/csv",
  })[ext] || "text/plain";
  const query = new URLSearchParams({ name: file.name, mimeType });
  return (await api("/attachments?" + query, "POST", await file.arrayBuffer(), mimeType)).attachment;
}
