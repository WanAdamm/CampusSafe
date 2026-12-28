/* CampusSafe drill phone PWA service worker.
   Caches only the offline shell for /sos. Dashboard pages and assets always use the network. */

const CACHE = "campussafe-shell-v2";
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
          if (fresh && fresh.ok) await cache.put("/sos", fresh.clone()).catch(() => {});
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
    event.respondWith(
      (async () => {
        // A legacy root-scoped worker may still control the operator dashboard during
        // migration; only the phone drill page may use the offline shell cache.
        const client = event.clientId ? await self.clients.get(event.clientId) : null;
        if (!client || new URL(client.url).pathname !== "/sos") {
          return fetch(request);
        }
        const cache = await caches.open(CACHE);
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) await cache.put(request, fresh.clone()).catch(() => {});
          return fresh;
        } catch {
          const cached = await cache.match(request, { ignoreSearch: true });
          if (cached) return cached;
          return new Response("", { status: 504, statusText: "Offline" });
        }
      })(),
    );
  }
});
