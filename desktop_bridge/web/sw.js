// Only provide a navigation fallback. Never intercept API calls or cache conversations.
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate" || new URL(event.request.url).pathname !== "/") return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Codex Remote</title><h2>暂时无法连接电脑</h2><p>请检查 Tailscale、电脑电源和 Windows 管理器。</p><a href="/">重新连接</a>',
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  )));
});
