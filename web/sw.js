// Caches only the app shell so the app opens without a connection.
// API responses are never cached here: company data stays in the page's own
// per-user, per-company store and is cleared on sign-out.
const SHELL = "pcon-shell-v1";
const FILES = ["/", "/app.js", "/styles.css", "/manifest.webmanifest"];
const API = /^\/(auth|t|me|health)(\/|$)/;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || API.test(url.pathname)) return;
  // Network first, so a deploy shows up on the next load; fall back to the cached shell offline.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) caches.open(SHELL).then((c) => c.put(FILES.includes(url.pathname) ? url.pathname : "/", res.clone()));
        return res;
      })
      .catch(() => caches.match(FILES.includes(url.pathname) ? url.pathname : "/")),
  );
});
