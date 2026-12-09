// Offline cache of the app shell: once opened with a connection, the app
// works with no coverage. Bump VERSION when any file changes.
const VERSION = "pyroprev-field-1.0.0";
const FILES = ["./", "index.html", "style.css", "app.js", "link.js", "geo.js",
               "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// network first (so an update is picked up when there is coverage), cache as fallback
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request).then((r) => {
      const copy = r.clone();
      caches.open(VERSION).then((c) => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })
      .then((r) => r || caches.match("index.html"))));
});
