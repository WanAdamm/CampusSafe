/* CampusSafe drill phone PWA service worker.
   Caches only the offline shell for /sos and static assets. Never caches /api/* or /ws/*. */

const CACHE = "campussafe-shell-v1";
const SHELL = [
  "/sos",
  "/manifest.webmanifest",
  "/assets/base.css",
  "/assets/sos.css",
  "/assets/sos.js",
  "/assets/icons/favicon.svg",
  "/assets/icons/icon-192.png",
  "/assets/icons/icon-512.png",
  "/assets/icons/apple-touch-icon.png",
  "/assets/fonts/public-sans-latin-var.woff2",
  "/assets/fonts/ibm-plex-mono-latin-400.woff2",
  "/assets/fonts/ibm-plex-mono-latin-500.woff2",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL.map((url) => new Request(url, { cache: "reload" })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("campussafe-") && key !== CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/")) return;

  if (request.mode === "navigate") {
    if (url.pathname !== "/sos") return;
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) cache.put("/sos", fresh.clone());
          return fresh;
        } catch {
          const cached = await cache.match("/sos");
          if (cached) return cached;
          return new Response(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CampusSafe Drill — offline</title><body style="font-family:system-ui;background:#171719;color:#fff;padding:24px"><p><strong>DRILL — not monitored for emergencies</strong></p><p>The drill phone page has not been cached yet. Reconnect to the Pi gateway and reload once.</p></body>',
            { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
      })(),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname === "/manifest.webmanifest") {
    const network = caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(request, { ignoreSearch: true });
      let update = null;
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) {
          await cache.put(request, fresh.clone()).catch(() => {});
        }
        update = fresh;
      } catch {
        update = null;
      }
      return { cached, update, failed: update === null };
    });
    event.waitUntil(network.then(() => {}).catch(() => {}));
    event.respondWith(
      (async () => {
        const { cached, update, failed } = await network;
        if (cached) return cached;
        if (!failed && update) return update;
        return new Response("", { status: 504, statusText: "Offline" });
      })(),
    );
  }
});
