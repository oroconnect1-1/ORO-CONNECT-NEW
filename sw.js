
"use strict";

const SHELL_CACHE = "oro-connect-shell-v6";
const RUNTIME_CACHE = "oro-connect-runtime-v3";
const SHELL_URLS = ["/", "/index.html"];
const OPTIONAL_URLS = ["/Manifest.json"];
const MAX_RUNTIME_CACHE_ITEMS = 150;
const NAV_TIMEOUT_MS = 8000;
const ASSET_TIMEOUT_MS = 5000;
const CALL_TTL_MS = 45000;               // Worker push TTL = 35s
const ICON = "/assets/img/icon.png";
const FIREBASE_VERSION = "10.8.1";
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyB3jbm1K9-CnBCmNe2tr8X0PCyE5JuyYqA",
  authDomain: "project-c7ebd36d-6b2a-4536-969.firebaseapp.com",
  projectId: "project-c7ebd36d-6b2a-4536-969",
  storageBucket: "project-c7ebd36d-6b2a-4536-969.firebasestorage.app",
  messagingSenderId: "863089635647",
  appId: "1:863089635647:web:433f1933e7d239e9fc238a"
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */
const cut = (value, max) => String(value == null ? "" : value).slice(0, max);

function isSafeRoomID(roomID) {
  return typeof roomID === "string" && /^[A-Za-z0-9_-]{1,150}$/.test(roomID);
}

function getSafeSameOriginURL(value) {
  try {
    const parsed = new URL(typeof value === "string" ? value : "/", self.location.origin);
    return parsed.origin === self.location.origin ? parsed : null;
  } catch { return null; }
}

const isCodeAsset = url => /\.(?:js|mjs|css)$/i.test(url.pathname);
const isStaticAsset = url => /\.(?:css|js|mjs|png|jpg|jpeg|webp|gif|svg|ico|woff2?|ttf|otf)$/i.test(url.pathname);

function isCacheableResponse(request, response) {
  if (!response || response.status !== 200 || response.type !== "basic") return false;
  if (request.method !== "GET" || request.headers.has("Authorization")) return false;
  const cc = (response.headers.get("Cache-Control") || "").toLowerCase();
  if (cc.includes("no-store") || cc.includes("private")) return false;
  if (response.headers.get("Vary") === "*" || response.headers.has("Set-Cookie")) return false;
  return true;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

function unavailable(message) {
  return new Response(message, { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function trimRuntimeCache() {
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    const keys = await cache.keys();
    for (const request of keys.slice(0, Math.max(0, keys.length - MAX_RUNTIME_CACHE_ITEMS))) await cache.delete(request);
  } catch (error) { console.error("[ORO-SW] Cache cleanup failed:", error); }
}

/* ------------------------------------------------------------------ */
/* NOTIFICATION CLICK — Firebase init dura galmeeffama                  */
/* Kan "oro:true" qabu qofa ofii ilaala; kan biraa (Firebase ofii         */
/* agarsiise) SDK'n akka ofii isaatti hojjechuuf dhiisa.                */
/* ------------------------------------------------------------------ */
self.addEventListener("notificationclick", event => {
  const data = event.notification.data || {};
  if (data.oro !== true) return;
  event.stopImmediatePropagation();
  event.notification.close();
  event.waitUntil(openFromNotification(data).catch(e => console.error("[ORO-SW] Click failed:", e)));
});

async function openFromNotification(data) {
  let target = new URL("/", self.location.origin);

  if (data.kind === "call" && isSafeRoomID(data.roomID)) {
    // Bilbilli yeroo isaa darbe yoo ta'e app qofa bani (app ofumaan status ilaala)
    if (Date.now() - Number(data.ts || 0) <= CALL_TTL_MS) target.searchParams.set("oroCall", data.roomID);
  } else {
    const parsed = getSafeSameOriginURL(data.url || "/");
    if (!parsed) return;
    target = parsed;
  }

  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) {
    try {
      if (new URL(client.url).origin !== self.location.origin) continue;
      if ("navigate" in client && client.url !== target.href) {
        const navigated = await client.navigate(target.href);
        await (navigated || client).focus();
      } else await client.focus();
      return;
    } catch (error) { console.warn("[ORO-SW] Existing window failed:", error); }
  }
  await self.clients.openWindow(target.href);
}

/* ------------------------------------------------------------------ */
/* FIREBASE CLOUD MESSAGING                                            */
/* ------------------------------------------------------------------ */
async function closeStaleCallNotifications() {
  try {
    const now = Date.now();
    for (const n of await self.registration.getNotifications()) {
      const d = n.data || {};
      if (d.oro === true && d.kind === "call" && now - Number(d.ts || 0) > CALL_TTL_MS) n.close();
    }
  } catch (_) {}
}

async function showIncomingCall(data) {
  await closeStaleCallNotifications();
  const isVideo = data.callType === "video";
  const who = data.isGroup === "true" ? cut(data.title || "Bilbila garee", 80) : cut(data.callerName || "ORO-CONNECT", 80);
  await self.registration.showNotification("📞 " + who, {
    body: isVideo ? "Bilbila viidiyoo dhufaa jira" : "Bilbila sagalee dhufaa jira",
    icon: ICON, badge: ICON,
    tag: "oro-call-" + data.roomID,
    renotify: true,
    requireInteraction: true,
    vibrate: [500, 250, 500, 250, 500, 250, 500],
    timestamp: Date.now(),
    data: { oro: true, kind: "call", roomID: data.roomID, ts: Date.now() }
  });
}

async function showGeneric(data) {
  let kind = "link", roomID = "", url = "/";
  if (typeof data.link === "string" && data.link.startsWith("call:") && isSafeRoomID(data.link.slice(5))) {
    kind = "call"; roomID = data.link.slice(5);
  } else {
    const target = getSafeSameOriginURL(data.url || data.link || "/");
    if (target) url = target.pathname + target.search + target.hash;   // URL badaa yoo ta'e "/" bani
  }
  const id = cut(data.notificationId || data.roomID || `oro-${Date.now()}`, 150);
  // Notification hin agarsiisne taanaan Chrome "site updated in background" jedha, kanaaf yeroo hundaa agarsiisna.
  await self.registration.showNotification(cut(data.title || "ORO-CONNECT", 100), {
    body: cut(data.body || "Beeksisa haaraa qabda.", 300),
    icon: ICON, badge: ICON, tag: id, renotify: true,
    data: { oro: true, kind, roomID, url, ts: Date.now() }
  });
}

async function handleBackgroundMessage(payload) {
  try {
    const data = (payload && payload.data) || {};
    const n = (payload && payload.notification) || {};
    // "notification" payload yoo jiraate Firebase SDK ofii agarsiisa; irra deebi'ee agarsiisuun double ta'a.
    if (n.title || n.body) return;
    if (data.type === "incoming_call" && isSafeRoomID(data.roomID)) return await showIncomingCall(data);
    return await showGeneric(data);
  } catch (error) { console.error("[ORO-FCM-SW] Background message failed:", error); }
}

try {
  importScripts(
    `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app-compat.js`,
    `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-messaging-compat.js`
  );
  if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
  firebase.messaging().onBackgroundMessage(handleBackgroundMessage);
} catch (error) {
  // Push hin deeggaramne yoo ta'e illee cache hojjachuu qaba (SW hin kufu)
  console.error("[ORO-SW] Firebase Messaging unavailable:", error);
}

/* ------------------------------------------------------------------ */
/* INSTALL / ACTIVATE                                                  */
/* ------------------------------------------------------------------ */
self.addEventListener("install", event => {
  event.waitUntil((async () => {
    // Precache best-effort: tokko kufe illee SW (fi push) install ta'a.
    const cache = await caches.open(SHELL_CACHE);
    await Promise.allSettled([...SHELL_URLS, ...OPTIONAL_URLS].map(u => cache.add(new Request(u, { cache: "reload" }))));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k =>
      (k.startsWith("oro-connect-shell-") && k !== SHELL_CACHE) ||
      (k.startsWith("oro-connect-runtime-") && k !== RUNTIME_CACHE)
    ).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

/* ------------------------------------------------------------------ */
/* FETCH                                                               */
/* ------------------------------------------------------------------ */
async function handleNavigation(event) {
  const request = event.request;
  const networkPromise = fetch(request).then(response => {
    try {
      const type = (response.headers.get("Content-Type") || "").toLowerCase();
      if (response.ok && response.type === "basic" && type.includes("text/html")) {
        const copy = response.clone();
        const put = caches.open(SHELL_CACHE).then(c => c.put("/index.html", copy)).catch(() => {});
        try { event.waitUntil(put); } catch (_) {}
      }
    } catch (_) {}
    return response;
  });
  try {
    return await withTimeout(networkPromise, NAV_TIMEOUT_MS);
  } catch (_) {
    networkPromise.catch(() => {});
    const cached = (await caches.match(request)) || (await caches.match("/index.html"));
    if (cached) return cached;
    try { return await networkPromise; }
    catch { return unavailable("ORO-CONNECT offline. Please reconnect."); }
  }
}

async function networkFirst(event, request) {       // JS / CSS: yeroo hundaa haaraa, offline taanaan cache
  const cache = await caches.open(RUNTIME_CACHE);
  const networkPromise = fetch(request);
  try {
    const response = await withTimeout(networkPromise, ASSET_TIMEOUT_MS);
    if (isCacheableResponse(request, response)) {
      event.waitUntil(cache.put(request, response.clone()).then(trimRuntimeCache).catch(() => {}));
    }
    return response;
  } catch (_) {
    networkPromise.catch(() => {});
    const cached = await cache.match(request);
    if (cached) return cached;
    try { return await networkPromise; } catch { return unavailable("This resource is unavailable offline."); }
  }
}

async function staleWhileRevalidate(event, request) {   // suuraa, font: saffisaan
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(request);
  const networkPromise = fetch(request).then(async response => {
    if (isCacheableResponse(request, response)) { await cache.put(request, response.clone()); await trimRuntimeCache(); }
    return response;
  });
  if (cached) { event.waitUntil(networkPromise.catch(() => {})); return cached; }
  try { return await networkPromise; } catch { return unavailable("This resource is unavailable offline."); }
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path.startsWith("/__/") || path.startsWith("/api/") || path.includes("/firestore/") || path.includes("/storage/")) return;
  if (path === "/sw.js" || path === "/firebase-messaging-sw.js") return;

  if (request.mode === "navigate") { event.respondWith(handleNavigation(event)); return; }
  if (!isStaticAsset(url)) return;
  event.respondWith(isCodeAsset(url) ? networkFirst(event, request) : staleWhileRevalidate(event, request));
});

console.info("[ORO-SW] ORO-CONNECT Service Worker loaded.");
