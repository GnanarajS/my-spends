"use strict";
// Keeps a copy of the app's files so it opens without internet.
// It never reads or writes your entries, which live in IndexedDB.
importScripts("version.js");

const PREFIX = "my-spends-files-";
const CACHE = PREFIX + self.APP_VERSION;
const FILES = [
  "./",
  "styles.css",
  "version.js",
  "app.js",
  "manifest.webmanifest",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
];

const HOME = new URL("./", self.location).href;
const ADDRESSES = new Set(FILES.map((file) => new URL(file, self.location).href));

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(FILES.map((file) => new Request(file, { cache: "reload" }))))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // Other sites on the same github.io address share this list, so remove
    // only this app's own old file copies.
    for (const name of await caches.keys()) {
      if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "use-new-version") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const address = url.origin + url.pathname;
  const key = address === `${HOME}index.html` ? HOME : address;
  if (!ADDRESSES.has(key)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return (await cache.match(key)) || fetch(event.request);
  })());
});
