// DarkKnight PWA Offline Service Worker (v0.80.3)
// Network-first for HTML navigation; cache-first for immutable Vite hashed assets & WASM decoder.
// Never registered inside Tauri Desktop or Vitest/jsdom.

const CACHE_VERSION = "v0.80.3";
const SHELL_CACHE = `dk-shell-${CACHE_VERSION}`;
const ASSET_CACHE = `dk-assets-${CACHE_VERSION}`;
const PRECACHE_URLS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icons/icon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon-180.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// Best-effort Periodic Background Sync hook (Chrome/Android PWAs)
self.addEventListener("periodicsync", (event) => {
  if (event.tag === "dk-drive-sync") {
    event.waitUntil(
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
        for (const c of clients) c.postMessage({ type: "DK_PERIODIC_SYNC" });
      })
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith("/@vite") ||
    url.pathname.startsWith("/@react-refresh") ||
    url.pathname.startsWith("/src/")
  ) {
    return;
  }

  // Bypass OAuth callback query strings (Google Photos PKCE redirect)
  if (url.searchParams.has("code") || url.searchParams.has("state")) {
    return;
  }

  // Navigation requests: network-first (bypassing HTTP cache) with offline index.html fallback
  if (req.mode === "navigate" || (req.headers.get("accept") || "").includes("text/html")) {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          if (
            res.ok &&
            res.type === "basic" &&
            (url.pathname === "/" || url.pathname === "/index.html")
          ) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put("/index.html", copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("/index.html").then((hit) => hit || Response.error()))
    );
    return;
  }

  // Manifest: network-first (bypassing HTTP cache) so PWA metadata updates propagate immediately
  if (url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          if (res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || Response.error()))
    );
    return;
  }

  // Immutable hashed chunks, WASM binary & icons: cache-first across both caches
  const isStaticAsset =
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname.endsWith(".wasm");

  if (isStaticAsset) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(ASSET_CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
  }
});
