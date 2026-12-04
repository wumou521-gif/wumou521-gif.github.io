const CACHE = "kitty-scan-v59";
// 只缓存静态图标等公开资源；页面（HTML）不缓存，避免绕过登录态
const ASSETS = ["./manifest.json", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.origin !== location.origin) return;        // 跨域行情接口不拦截
  if (url.pathname.startsWith("/api/")) return;       // 接口不缓存
  const ext = url.pathname.split(".").pop().toLowerCase();
  if (["html", "", "htm"].includes(ext)) return;      // 页面永远走网络（保护登录态）
  e.respondWith(
    caches.match(e.request).then(m => m || fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {}); }
      return r;
    }).catch(() => m))
  );
});
