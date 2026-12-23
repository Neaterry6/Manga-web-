/* ============================================================
   MangaVerse — Service Worker (offline cache + install)
   ============================================================ */
// v2: the paper redesign. A new name makes the old cache get dropped on
// activate, so returning visitors actually see the new UI instead of the
// shell they cached months ago.
// v3: network-first, so a new deploy is never hidden behind an old cache.
const CACHE = "mv-cache-v3";
const ASSETS = [
  "/",
  "/index.html",
  "/manifest.json",
  "/css/styles.css",
  "/css/mobile-redesign.css",
  "/css/paper.css",
  "/js/api.js",
  "/js/app.js",
  "/js/auth.js",
  "/js/cloud.js",
  "/js/data.js",
  "/js/social.js",
  "/js/translate.js",
  "/worker.js"
];

// Install: cache core assets
self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

// Activate: clean old caches
self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k !== CACHE).map(k => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

// Fetch: serve from cache first, fallback to network
self.addEventListener("fetch", e => {
  // Skip non-GET, API calls, and data URIs
  if (e.request.method !== "GET" ||
      e.request.url.includes("api.mangadex") ||
      e.request.url.includes("graphql.anilist") ||
      e.request.url.startsWith("data:") ||
      e.request.url.startsWith("blob:")) {
    return;
  }
  /*
   * Network first, cache as the fallback.
   *
   * Cache-first meant a returning visitor kept the js and css they had
   * cached, so every fix looked like it had not been deployed. Fresh content
   * matters more than saving one request, and offline still works because the
   * catch reads the cache.
   */
  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok) {
        const clone = res.clone();
        caches.open(CACHE).then(cache => cache.put(e.request, clone));
      }
      return res;
    }).catch(() => caches.match(e.request).then(cached => cached || new Response("Offline", { status: 503 })))
  );
});
