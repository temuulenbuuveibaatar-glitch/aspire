// Aspire service worker: reminder notifications while the app is closed, and opening with no network.
// - push: shows the reminder (title, body, tag) the server sent; nothing else is read from it.
// - notificationclick: focuses an open Aspire tab, else opens "/" (never a URL from the message).
// - fetch: only same-origin GETs.
//   Hashed build files (/_next/static/) are served from the cache first: a name never changes its content.
//   "/" is two pages: the app for a signed-in person, and the public opening page (with the weather
//   where the visitor is) for everybody else. Only the app is ever kept, and the worker cannot tell
//   the two apart, so the page itself says so: once the sign-in service has named the person, the
//   app sends "aspire:signed-in". A device with no kept page then gets one fetched for it, together
//   with the build files that page names. A device that has one sets each later answer to "/"
//   aside, and that answer replaces the kept page only when the page it made says it was the app.
//   The opening page is therefore never shown from the cache, where its weather would be old with
//   nothing saying so.
//   While a page is kept, "/" still goes to the network first. A good answer is shown. When the
//   network is gone, the server is failing, or nothing has come within PAGE_WAIT_MS, the kept page
//   is shown instead. A new deploy is therefore never stuck behind an old page.
//   Every other page load goes to the network and falls back to a static offline page.
//   Never kept: /api/* (answers that belong to a person), /login and every page but "/", anything
//   cross-origin (the sign-in provider included), a redirect, and any answer that is not a 200 page.
// - message "aspire:signed-out": the kept page and anything set aside are deleted, so the app does
//   not open offline for the next person on this device.
// The kept page is the same for every signed-in person (it carries no name, mail or data); what the
// dashboard saved lives in IndexedDB under the person's own id (lib/offline-store.ts).
const VERSION = "v2";
const STATIC = `aspire-static-${VERSION}`;
const OFFLINE = `aspire-offline-${VERSION}`;
// Its own number: an earlier build kept the opening page here too, and those copies must go.
const SHELL = "aspire-shell-v3";
const OFFLINE_URL = "/offline.html";
const SHELL_URL = "/";
// Where an answer to "/" waits until its page says what it was. The page's client id follows.
const ASIDE_URL = "/__aspire/aside/";
const MAX_STATIC = 300;
// A page names a few dozen build files; more than this is not a page of ours.
const MAX_PAGE_FILES = 80;
const PAGE_WAIT_MS = 4000;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(OFFLINE).then((c) => c.add(new Request(OFFLINE_URL, { cache: "reload" }))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  const mine = [STATIC, OFFLINE, SHELL];
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n.startsWith("aspire-") && !mine.includes(n)).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_STATIC; i++) await cache.delete(keys[i]);
}

async function cacheFirst(request) {
  const cache = await caches.open(STATIC);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok && res.status === 200 && res.type === "basic") {
    await cache.put(request, res.clone());
    trim(cache);
  }
  return res;
}

const offlinePage = async () => (await caches.match(OFFLINE_URL, { cacheName: OFFLINE })) ?? Response.error();

async function pageOrOffline(request) {
  try {
    return await fetch(request);
  } catch {
    return offlinePage();
  }
}

// Only a finished, same-origin 200 HTML page is kept: never a redirect (to sign-in, say) or an error.
const keepable = (res) => res.ok && res.status === 200 && res.type === "basic" && !res.redirected && (res.headers.get("content-type") || "").includes("text/html");

// Answers to "/" that are still being written aside, by the client they were for.
const writing = new Map();
// The one fetch that makes the first kept page, shared by every tab that asks at the same moment.
let making = null;

async function dropAside(cache) {
  for (const req of await cache.keys()) if (new URL(req.url).pathname.startsWith(ASIDE_URL)) await cache.delete(req);
}

async function appPage(event, plain) {
  const cache = await caches.open(SHELL);
  const kept = await cache.match(SHELL_URL);
  const client = event.resultingClientId || "";
  const fresh = fetch(event.request).then((res) => {
    // Only a device that already holds the app page sets answers aside. The copy is taken before the
    // page starts to read the answer, and written beside it: the page streams and must not wait.
    if (kept && plain && keepable(res)) {
      const copy = res.clone();
      const put = dropAside(cache)
        .then(() => cache.put(ASIDE_URL + client, copy))
        .catch(() => undefined);
      if (writing.size > 20) writing.clear();
      writing.set(client, put);
      event.waitUntil(put);
    }
    return res;
  });
  // The worker stays alive for a late answer, so the copy is renewed even when the kept page was shown.
  event.waitUntil(fresh.catch(() => undefined));
  try {
    if (!kept) return await fresh;
    const res = await Promise.race([fresh, new Promise((resolve) => setTimeout(() => resolve(null), PAGE_WAIT_MS))]);
    // No answer in time, or the server is failing: the kept page opens and shows what the device saved.
    return res && res.status < 500 ? res : kept;
  } catch {
    return kept ?? offlinePage();
  }
}

// The build files a page names, fetched into the cache now. The first kept page is made on a visit
// whose own files were loaded before this worker was in charge, so without this the kept page
// would open with no network and find none of its scripts. A file that fails is simply not kept.
async function keepFilesOf(html) {
  const names = [...new Set(html.match(/\/_next\/static\/[^"'\\<>\s)]+/g) || [])].slice(0, MAX_PAGE_FILES);
  const cache = await caches.open(STATIC);
  await Promise.all(
    names.map(async (name) => {
      if (await cache.match(name)) return;
      const res = await fetch(new Request(name)).catch(() => null);
      if (res && res.ok && res.status === 200 && res.type === "basic") await cache.put(name, res);
    }),
  );
}

// The first kept page: asked for by the worker itself, with the person's session, right after the
// sign-in service confirmed it. A redirect (a session that needs renewing) is not followed into the cache.
function makeShell(cache) {
  making ??= fetch(new Request(SHELL_URL, { credentials: "same-origin", cache: "no-store", headers: { Accept: "text/html" } }))
    .then(async (res) => {
      if (!keepable(res)) return;
      const html = await res.clone().text();
      await cache.put(SHELL_URL, res);
      await keepFilesOf(html);
    })
    .catch(() => undefined)
    .then(() => {
      making = null;
    });
  return making;
}

// The app is on screen for a signed-in person. `serverMade`: this page's own HTML was the app (it was
// not reached by a link from the opening page), so the answer set aside for it is the app page.
async function keepShell(client, serverMade) {
  const cache = await caches.open(SHELL);
  // A browser that names no client for a page load has one shared place for the answer.
  await Promise.all([writing.get(client), writing.get("")]);
  writing.delete(client);
  const aside = serverMade ? ((await cache.match(ASIDE_URL + client)) ?? (await cache.match(ASIDE_URL))) : undefined;
  if (aside) {
    await cache.put(SHELL_URL, aside);
    await dropAside(cache);
  } else if (!(await cache.match(SHELL_URL))) await makeShell(cache);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/_next/static/")) event.respondWith(cacheFirst(req));
  else if (req.mode !== "navigate") return;
  // A "/" with a query (a language preview of the opening page) is served the same way but never kept.
  else if (url.pathname === SHELL_URL) event.respondWith(appPage(event, url.search === ""));
  else event.respondWith(pageOrOffline(req));
});

self.addEventListener("message", (event) => {
  const type = event.data && event.data.type;
  if (type === "aspire:signed-out") event.waitUntil(caches.delete(SHELL));
  else if (type === "aspire:signed-in") event.waitUntil(keepShell((event.source && event.source.id) || "", event.data.page === true).catch(() => undefined));
});

const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = text(data.title, 60) || "Aspire";
  const body = text(data.body, 500);
  const tag = text(data.tag, 64) || "aspire";
  event.waitUntil(self.registration.showNotification(title, { body, tag, renotify: true, requireInteraction: true, icon: "/favicon.ico" }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => new URL(c.url).origin === self.location.origin);
      return open ? open.focus() : self.clients.openWindow("/");
    }),
  );
});
