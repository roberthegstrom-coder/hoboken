// Gör Höboken installerbar och snabb att starta. Appens egna filer hämtas från nätet i första hand
// (så att uppdateringar syns direkt) och från cachen om nätet saknas. Datan från databasen cachas aldrig.
const CACHE = "hoboken-v10";
const SHELL = ["./", "./index.html", "./app.js", "./calc.js", "./config.js", "./excel.js", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.hostname.endsWith("supabase.co")) return; // datan: alltid direkt från databasen
  const own = url.origin === self.location.origin;
  const lib = url.hostname === "cdn.jsdelivr.net";
  if (!own && !lib) return;
  // Egna filer: fråga alltid servern om nyaste versionen (förbi webbläsarens cache), så att ändringar syns direkt.
  e.respondWith(
    fetch(e.request, own ? { cache: "no-cache" } : undefined)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || caches.match("./index.html")))
  );
});
