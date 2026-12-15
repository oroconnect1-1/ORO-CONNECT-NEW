
   /*ORO-CONNECT — Worker "oro-calls"  (PRODUCTION, SIRREEFFAME) */

const SFU = "https://rtc.live.cloudflare.com/v1";
const ROOM_RE = /^oro_[0-9a-fA-F-]{32,40}$/;
const SESSION_RE = /^[0-9a-zA-Z_-]{8,128}$/;
const ACTIVE = ["calling", "accepted", "ongoing"];
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PARTICIPANTS = 8;
const DEFAULT_ORIGINS = [
  "https://oro-connect-1-d6845.web.app",
  "https://project-c7ebd36d-6b2a-4536-969.firebaseapp.com",
  "https://oro-connect-new.pages.dev",
  "https://oroconnect1-1.github.io",
  "https://localhost",
  "http://localhost",
  "capacitor://localhost"
];
export default {
  async fetch(req, env, ctx) {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!cors["Access-Control-Allow-Origin"] && req.headers.get("Origin")) return json({ error: "Origin not allowed" }, 403, cors);
    if (!["POST", "PUT"].includes(req.method)) return json({ error: "Method not allowed" }, 405, cors);

    try {
      const url = new URL(req.url);
      const route = url.pathname.replace(/\/+$/, "");
      if (!route.startsWith("/call/")) return json({ error: "Not found" }, 404, cors);
      if (!env.FIREBASE_PROJECT_ID) return json({ error: "Service not configured" }, 503, cors);

      if (Number(req.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) return json({ error: "Request too large" }, 413, cors);

      const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const user = await verifyFirebaseToken(bearer, env).catch(() => null);
      if (!user) return json({ error: "Unauthorized" }, 401, cors);

      const raw = await req.text();
      if (raw.length > MAX_BODY_BYTES) return json({ error: "Request too large" }, 413, cors);
      let input = {};
      try { input = raw ? JSON.parse(raw) : {}; } catch { return json({ error: "Invalid JSON" }, 400, cors); }
      if (!input || typeof input !== "object" || Array.isArray(input)) return json({ error: "Invalid body" }, 400, cors);

      const roomID = String(input.roomID || "");
      if (!ROOM_RE.test(roomID)) return json({ error: "roomID sirrii miti" }, 400, cors);

      // Rules ID token USER'tti hojjata (user participant yoo hin taane Firestore 403 deebisa)
      const call = await readCallAsUser(roomID, bearer, env);
      if (!call) return json({ error: "Call hin argamne / hayyama hin qabdu" }, 403, cors);
      if (!call.participantIDs.includes(user.uid)) return json({ error: "Participant miti" }, 403, cors);
      /* SIRREESSA 2: hirmaattota baay'ee (>8) hin hayyamamu */
      if (call.participantIDs.length > MAX_PARTICIPANTS) return json({ error: "Hirmaattonni baay'ee" }, 403, cors);

      if (route === "/call/notify") return await notify(call, roomID, user, env, cors);

      // SFU routes: call hojjachaa jiru qofa
      if (!ACTIVE.includes(call.status)) return json({ error: "Call xumurameera" }, 409, cors);

      if (route === "/call/session") {
        const r = await sfu(env, "POST", "/sessions/new");
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data.errorCode) return json(data && Object.keys(data).length ? data : { error: "SFU error" }, r.ok ? 200 : 502, cors);
        data.iceServers = await iceServers(env);
        return json(data, 200, cors);
      }

      const sessionId = String(input.sessionId || "");
      if (!SESSION_RE.test(sessionId)) return json({ error: "sessionId sirrii miti" }, 400, cors);
      const body = input.body && typeof input.body === "object" ? input.body : {};

      if (route === "/call/tracks")      return await proxy(env, "POST", `/sessions/${sessionId}/tracks/new`, body, cors);
      if (route === "/call/renegotiate") return await proxy(env, "PUT",  `/sessions/${sessionId}/renegotiate`, body, cors);
      if (route === "/call/close")       return await proxy(env, "PUT",  `/sessions/${sessionId}/tracks/close`, body, cors);

      return json({ error: "Not found" }, 404, cors);
    } catch (e) {
      console.error("[ORO-CALLS ERROR]", e && e.message || e);
      return json({ error: "Server error" }, 500, cors);
    }
  }
};

/* ---------------- helpers ---------------- */
function corsHeaders(req, env) {
  const allowed = new Set([...BUILTIN_ORIGINS, ...String(env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean)]);
  const origin = req.headers.get("Origin") || "";
  const h = {
    "Access-Control-Allow-Methods": "POST,PUT,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) || origin === "ionic://localhost";
  if (origin && (allowed.has(origin) || local)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function sfu(env, method, path, body) {
  return fetch(`${SFU}/apps/${env.CF_REALTIME_APP_ID}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.CF_REALTIME_APP_SECRET}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}
async function proxy(env, method, path, body, cors) {
  const r = await sfu(env, method, path, body);
  const text = await r.text();
  return new Response(text, { status: r.status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
async function iceServers(env) {
  const list = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
  try {
    const r = await fetch(`${SFU}/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CF_TURN_KEY_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 86400 })
    });
    if (r.ok) {
      const d = await r.json();
      const ice = d.iceServers;
      if (Array.isArray(ice)) list.push(...ice); else if (ice) list.push(ice);
    } else console.warn("[ORO-CALLS] TURN HTTP", r.status);
  } catch (_) { /* TURN hin argamne — STUN qofaan itti fufa */ }
  return list;
}

/* ---------------- Firebase ID token (RS256) ---------------- */
let jwkCache = { keys: null, exp: 0 };
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), c => c.charCodeAt(0));
async function getJwks(force) {
  if (!force && jwkCache.keys && Date.now() < jwkCache.exp) return jwkCache.keys;
  const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  if (!r.ok) throw new Error("jwks http " + r.status);
  const d = await r.json();
  if (!Array.isArray(d.keys)) throw new Error("jwks shape");
  jwkCache = { keys: d.keys, exp: Date.now() + 3600e3 };
  return d.keys;
}
async function verifyFirebaseToken(token, env) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("bad token");
  const header = JSON.parse(new TextDecoder().decode(b64u(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64u(parts[1])));
  if (header.alg !== "RS256") throw new Error("alg");
  let jwk = (await getJwks(false)).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await getJwks(true)).find(k => k.kid === header.kid); // key rotation
  if (!jwk) throw new Error("kid");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  const now = Math.floor(Date.now() / 1000);
  if (!ok || payload.aud !== env.FIREBASE_PROJECT_ID || payload.iss !== `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}` ||
      payload.exp < now || payload.iat > now + 300 || !payload.sub || typeof payload.sub !== "string") throw new Error("claims");
  return { uid: payload.sub };
}

/* ---------------- Firestore REST ---------------- */
const fsBase = env => `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const sv = f => (f && f.stringValue) || "";
const arr = f => ((f && f.arrayValue && f.arrayValue.values) || []).map(v => v.stringValue).filter(Boolean);
function parseCall(doc) {
  const f = doc.fields || {};
  return {
    callerID: sv(f.callerID), callerName: sv(f.callerName), receiverID: sv(f.receiverID),
    title: sv(f.title), type: sv(f.type), status: sv(f.status),
    isGroup: !!(f.isGroup && f.isGroup.booleanValue),
    participantIDs: arr(f.participantIDs), declinedIDs: arr(f.declinedIDs)
  };
}
async function readCallAsUser(roomID, idToken, env) {
  const r = await fetch(`${fsBase(env)}/calls/${roomID}`, { headers: { Authorization: `Bearer ${idToken}` } });
  if (!r.ok) return null;
  return parseCall(await r.json());
}

/* ---------------- Service-account OAuth (FCM + admin Firestore) ---------------- */
let saCache = { token: null, exp: 0 };
async function saToken(env) {
  if (saCache.token && Date.now() < saCache.exp) return saCache.token;
  const sa = JSON.parse(env.FCM_SA_JSON);
  const enc = o => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email, sub: sa.client_email, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    scope: "https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore"
  });
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const sigB64 = btoa(String.fromCharCode(...sig)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + unsigned + "." + sigB64
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("SA token failed");
  saCache = { token: d.access_token, exp: Date.now() + (d.expires_in - 120) * 1000 };
  return d.access_token;
}

/* ---------------- FCM: incoming call push ---------------- */
async function notify(call, roomID, user, env, cors) {
  // Caller qofti push erga; call ammallee "calling" ta'uu qaba
  if (call.callerID !== user.uid || call.status !== "calling") return json({ ok: false, reason: "not-caller-or-not-calling" }, 200, cors);
  if (!env.FCM_SA_JSON) return json({ ok: false, reason: "push-not-configured" }, 200, cors);

  // Push spam ittisuuf (optional binding)
  if (env.CALL_NOTIFY_LIMITER) {
    try {
      const lim = await env.CALL_NOTIFY_LIMITER.limit({ key: user.uid + ":" + roomID });
      if (!lim.success) return json({ ok: false, reason: "rate-limited" }, 429, cors);
    } catch (_) { /* limiter rakkoo yoo qabaate itti fufi */ }
  }

  const access = await saToken(env);
  const targets = call.participantIDs.filter(id => id !== call.callerID && !call.declinedIDs.includes(id));
  const isVideo = call.type === "video";
  /* SIRREESSA 3: title/body (service worker agarsiisuuf) */
  const pushTitle = (call.isGroup ? (call.title || call.callerName) : call.callerName) || "ORO-CONNECT";
  const pushBody = (call.isGroup ? "Bilbila garee " : "Bilbila ") + (isVideo ? "viidiyoo" : "sagalee") + " dhufaa jira";
  let sent = 0;
  await Promise.all(targets.map(async uid => {
    const lr = await fetch(`${fsBase(env)}/users/${encodeURIComponent(uid)}/private/fcm/tokens?pageSize=20`, { headers: { Authorization: `Bearer ${access}` } });
    if (!lr.ok) return;
    const docs = (await lr.json()).documents || [];
    await Promise.all(docs.map(async d => {
      /* SIRREESSA 4: token active:false ta'e hin ergin */
      if (d.fields && d.fields.active && d.fields.active.booleanValue === false) return;
      const token = (d.fields && sv(d.fields.fcmToken)) || d.name.split("/").pop();
      const r = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: {
          token,
          data: { type: "incoming_call", roomID, callType: call.type, callerID: call.callerID,
                  callerName: call.callerName, isGroup: String(call.isGroup), title: pushTitle, body: pushBody,
                  /* SIRREESSA 5: client (foreground FCM) recipientUid === uid barbaada; kan hin jirre "Invalid call notification" jedha */
                  recipientUid: uid },
          android: { priority: "HIGH", ttl: "35s" },
          apns: { headers: { "apns-priority": "10", "apns-expiration": String(Math.floor(Date.now() / 1000) + 35) } },
          webpush: { headers: { Urgency: "high", TTL: "35" } }
        } })
      });
      if (r.ok) { sent++; return; }
      // Token dhaabbate (UNREGISTERED) qofa haqi. 400 INVALID_ARGUMENT payload rakkoo ta'uu waan danda'uuf token hin haqin.
      let unregistered = r.status === 404;
      if (!unregistered) {
        try {
          const e = await r.json();
          unregistered = (e.error?.details || []).some(x => x.errorCode === "UNREGISTERED") || e.error?.status === "NOT_FOUND";
        } catch (_) {}
      } else await r.text().catch(() => {});
      if (unregistered) {
        await fetch(`https://firestore.googleapis.com/v1/${d.name}`, { method: "DELETE", headers: { Authorization: `Bearer ${access}` } }).catch(() => {});
      }
    }));
  }));
  return json({ ok: true, sent }, 200, cors);
}
