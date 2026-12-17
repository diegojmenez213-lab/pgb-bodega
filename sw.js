// sw.js — Service Worker PWA (Red primero, sin caché vieja de módulos JS)
const CACHE_NAME = "nexus-ve-shell-v3";
const SHELL_ASSETS = [
  "/venezuela/index.html",
  "/venezuela/css/ve-theme.css"
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(SHELL_ASSETS).catch(() => {})
    )
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function respuestaSinConexion() {
  return new Response("Sin conexión a internet. Verifica tu señal e intenta nuevamente.", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  const esModuloJs =
    url.pathname.endsWith(".js") ||
    url.pathname.startsWith("/venezuela/modules/") ||
    url.pathname.startsWith("/venezuela/core/");

  if (esModuloJs) {
    event.respondWith(
      fetch(event.request.url, { cache: "no-cache", credentials: "same-origin" })
        .catch(() => caches.match(event.request).then((r) => r || respuestaSinConexion()))
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const copia = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copia)).catch(() => {});
        }
        return resp;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.mode === "navigate") {
          const shell = await caches.match("/venezuela/index.html");
          if (shell) return shell;
        }
        return respuestaSinConexion();
      })
  );
});
