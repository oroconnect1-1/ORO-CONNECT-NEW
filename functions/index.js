"use strict";
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const Timestamp = admin.firestore.Timestamp;

const REGION = "us-central1";
const APP_ORIGIN = "https://oro-connect-1-d6845.web.app";
const DELETE_TIMEOUT = 540;

setGlobalOptions({ region: REGION, maxInstances: 20 });

// Callable hundi App Check barbaada (client App Check qabaachuu qaba).
const CALLABLE = { region: REGION, enforceAppCheck: true };

// Lazy: bucket/RTDB hin qabne yoo ta'e module load irratti hin kufu.
const getBucket = () => admin.storage().bucket();
const getRtdb = () => admin.database();

const INVALID_FCM_ERRORS = [
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
];

/* =====================================================
   0. SHARED HELPERS
===================================================== */

function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Dura account keessan seenaa.");
  return request.auth.uid;
}

function requireAdmin(request) {
  requireAuth(request);
  if (request.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Hojii kana Admin qofatu raawwachuu danda'a.");
  }
  return request.auth.uid;
}

/** Trigger retry loop dheeraa (guyyaa 7) ittisuuf: event dulloomaa yoo ta'e dhiisi. */
function isStaleEvent(event, maxAgeMs) {
  const t = Date.parse(event && event.time);
  return Number.isFinite(t) && Date.now() - t > maxAgeMs;
}

/** User tokkoof daqiiqaa keessatti max yeroo. Doc `rateLimits` — Firestore TTL: expireAt. */
async function throttle(uid, bucketName, max) {
  const win = Math.floor(Date.now() / 60000);
  const ref = db.doc(`rateLimits/${bucketName}_${uid}_${win}`);
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const n = s.exists ? Number(s.data().n || 0) : 0;
    if (n >= max) throw new HttpsError("resource-exhausted", "Too many requests");
    tx.set(ref, { n: n + 1, expireAt: Timestamp.fromMillis((win + 5) * 60000) });
  });
}

/* =====================================================
   1. SUPABASE + FIREBASE AUTH ROLE
===================================================== */

exports.ensureSupabaseRole = onCall(CALLABLE, async (request) => {
  const uid = requireAuth(request);
  let stage = "getUser";
  try {
    const userRecord = await admin.auth().getUser(uid);
    const existingClaims = userRecord.customClaims || {};
    if (existingClaims.role !== "authenticated") {
      stage = "setCustomUserClaims";
      await admin.auth().setCustomUserClaims(uid, { ...existingClaims, role: "authenticated" });
    }
    return { success: true, uid, role: "authenticated" };
  } catch (error) {
    console.error("[ORO-SUPABASE] ROLE ERROR:", { uid, stage, code: error.code || null, message: error.message || String(error) });
    throw new HttpsError("internal", "Supabase role assignment failed.");
  }
});

/* =====================================================
   2. DELETE MY ACCOUNT
===================================================== */

async function deleteQuery(queryRef) {
  let deleted = 0;
  for (;;) {
    const snapshot = await queryRef.limit(200).get();
    if (snapshot.empty) break;
    for (const document of snapshot.docs) {
      await db.recursiveDelete(document.ref);
      deleted++;
    }
  }
  return deleted;
}

async function deleteStoragePrefix(prefix) {
  // force: dogoggora tokko irratti hin dhaabbatu; 404 ni dhiisa.
  await getBucket().deleteFiles({ prefix, force: true });
}

exports.deleteMyAccount = onCall(
  { ...CALLABLE, timeoutSeconds: DELETE_TIMEOUT, memory: "1GiB" },
  async (request) => {
    const uid = requireAuth(request);

    // Recent login (5 daqiiqaa).
    const authTime = Number(request.auth.token.auth_time || 0);
    const now = Math.floor(Date.now() / 1000);
    if (!authTime || now - authTime > 5 * 60) {
      throw new HttpsError("failed-precondition", "Nageenyaaf irra deebi'anii seenuun barbaachisa.");
    }

    // Kaffaltiin hin xumuramne yoo jiraate haquu hin eeyyamamu.
    const pending = await db.collection("payouts")
      .where("userId", "==", uid).where("status", "==", "pending").limit(1).get();
    if (!pending.empty) {
      throw new HttpsError("failed-precondition", "Payout hin xumuramne jira. Dura xumuramuu isaa eegaa.");
    }

    const userRef = db.collection("users").doc(uid);

    try {
      for (const field of ["userId", "uid"]) {
        await deleteQuery(db.collection("posts").where(field, "==", uid));
        await deleteQuery(db.collection("stories").where(field, "==", uid));
        await deleteQuery(db.collection("videos").where(field, "==", uid));
      }
      await deleteQuery(db.collection("calls").where("callerID", "==", uid));
      await deleteQuery(db.collection("calls").where("receiverID", "==", uid));
      await deleteQuery(db.collection("callLogs").where("participantIDs", "array-contains", uid));
      await deleteQuery(db.collection("notifications").where("fromUserId", "==", uid));
      await deleteQuery(db.collection("notifications").where("toUserId", "==", uid));
      await deleteQuery(db.collection("unlocks").where("userId", "==", uid));
      await deleteQuery(db.collection("views").where("userId", "==", uid));

      await deleteStoragePrefix(`users/${uid}/`);
      await deleteStoragePrefix(`profiles/${uid}/`);

      await getRtdb().ref(`status/${uid}`).remove();

      // Wallet/subscription haqi; ledger/topups/payouts seera herregaaf eegamu (userId qofa hafa).
      await db.doc(`wallets/${uid}`).delete();
      await db.doc(`subscriptions/${uid}`).delete();
      await db.doc(`viewStats/${uid}`).delete();

      await db.recursiveDelete(userRef);
      await admin.auth().deleteUser(uid);

      console.log("[ORO-DELETE] Account deleted:", uid);
      return { success: true, message: "Account fi ragaan isaa haqameera." };
    } catch (error) {
      console.error("[ORO-DELETE] Failed:", uid, error);
      throw new HttpsError("internal", "Account haquun guutuu hin milkoofne. Deeggarsa qunnamaa.");
    }
  }
);

/* =====================================================
   3. NOTIFICATIONS
===================================================== */

const DELIVERY_TTL_MS = 7 * 24 * 3600 * 1000; // Firestore TTL: notificationDelivery.expireAt

async function claimNotificationDelivery(notificationId) {
  const ref = db.collection("notificationDelivery").doc(String(notificationId));
  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const now = Date.now();
    if (snapshot.exists) {
      const data = snapshot.data();
      if (data.status === "sent") return false;
      if (data.status === "sending" && now - Number(data.startedAt || 0) < 120000) return false;
    }
    tx.set(ref, {
      status: "sending",
      startedAt: now,
      updatedAt: FV.serverTimestamp(),
      expireAt: Timestamp.fromMillis(now + DELIVERY_TTL_MS),
    }, { merge: true });
    return true;
  });
}

async function completeNotificationDelivery(notificationId) {
  await db.collection("notificationDelivery").doc(String(notificationId))
    .set({ status: "sent", sentAt: FV.serverTimestamp() }, { merge: true });
}

async function failNotificationDelivery(notificationId, error) {
  await db.collection("notificationDelivery").doc(String(notificationId)).set({
    status: "failed",
    error: String((error && error.message) || "Unknown error").slice(0, 300),
    updatedAt: FV.serverTimestamp(),
  }, { merge: true });
}

function getNotificationTitle(type) {
  const titles = {
    like: "ORO-CONNECT ❤️", reaction: "ORO-CONNECT ❤️", comment: "ORO-CONNECT 💬", reply: "ORO-CONNECT 💬",
    follow: "ORO-CONNECT 👤", message: "ORO-CONNECT ✉️", new_voice_message: "ORO-CONNECT 🎤",
    call: "ORO-CONNECT 📞", incoming_call: "ORO-CONNECT 📞", mention: "ORO-CONNECT @",
    share: "ORO-CONNECT 🔗", general: "ORO-CONNECT",
  };
  const n = String(type || "general").toLowerCase().trim();
  return titles[n] || (n.startsWith("reaction_") ? titles.reaction : titles.general);
}

function getNotificationBody(data) {
  return String(data.text || data.body || "Beeksisa haaraa qabda.").slice(0, 250);
}

function getSafeNotificationUrl(value) {
  const fallback = "/";
  if (typeof value !== "string" || !value.trim() || value.length > 500) return fallback;
  const url = value.trim();
  if (!url.startsWith("/") || url.startsWith("//") || url.includes("\\") || /[\u0000-\u001F\u007F]/.test(url)) return fallback;
  try {
    const parsed = new URL(url, APP_ORIGIN);
    if (parsed.origin !== APP_ORIGIN) return fallback;
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return fallback;
  }
}

function isValidTime(v) { return typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v); }
function toMinutes(v) { const [h, m] = v.split(":").map(Number); return h * 60 + m; }

function minutesNowIn(timezone) {
  const fmt = (tz) => {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
    return Number(parts.find((p) => p.type === "hour").value) * 60 + Number(parts.find((p) => p.type === "minute").value);
  };
  try { return fmt(timezone); } catch { return fmt("Africa/Addis_Ababa"); }
}

function isDNDActive(settings) {
  if (settings.dnd !== true) return false;
  const start = settings.dndStart || "22:00";
  const end = settings.dndEnd || "07:00";
  if (!isValidTime(start) || !isValidTime(end) || start === end) return false;
  const tz = typeof settings.timezone === "string" && settings.timezone.length <= 100 ? settings.timezone : "Africa/Addis_Ababa";
  const cur = minutesNowIn(tz), s = toMinutes(start), e = toMinutes(end);
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

function getNotificationSettingKey(type) {
  const n = String(type || "general").toLowerCase().trim();
  if (n === "like" || n === "reaction" || n.startsWith("reaction_")) return "likes";
  if (n === "comment" || n === "reply") return "comments";
  if (n === "message" || n === "new_voice_message") return "messages";
  if (n === "call" || n === "incoming_call") return "calls";
  if (["mention", "follow", "unfollow", "invitation", "invite", "suggestion"].includes(n)) return "mentions";
  if (n === "share") return "shares";
  return null;
}

async function isNotificationAllowedForUser(uid, type) {
  if (!uid || typeof uid !== "string") return false;
  const settingKey = getNotificationSettingKey(type);
  if (!settingKey) return false;
  try {
    const snapshot = await db.collection("users").doc(uid).collection("settings").doc("notifications").get();
    const settings = snapshot.exists ? snapshot.data() : {};
    if (settings.push === false) return false;
    if (settings[settingKey] === false) return false;
    if (isDNDActive(settings)) return false;
    return true;
  } catch (error) {
    console.error("[ORO-NOTIFICATIONS] Settings check failed:", error);
    return false;
  }
}

async function getUserFCMTokens(uid) {
  const snapshot = await db.collection("users").doc(uid).collection("private").doc("fcm")
    .collection("tokens").where("active", "==", true).get();
  const tokens = [];
  for (const doc of snapshot.docs) {
    const token = doc.get("fcmToken");
    if (typeof token === "string" && token.length >= 20) tokens.push({ token, ref: doc.ref });
  }
  return tokens;
}

async function sendToUserDevices(uid, message, logPrefix) {
  const devices = await getUserFCMTokens(uid);
  if (!devices.length) {
    console.info(`${logPrefix} Active FCM token hin jiru:`, uid);
    return { successCount: 0, failureCount: 0 };
  }
  let successCount = 0, failureCount = 0;
  for (let i = 0; i < devices.length; i += 500) {
    const batch = devices.slice(i, i + 500);
    const response = await admin.messaging().sendEachForMulticast({ ...message, tokens: batch.map((d) => d.token) });
    successCount += response.successCount;
    failureCount += response.failureCount;
    const cleanup = [];
    response.responses.forEach((result, index) => {
      if (result.success) return;
      const code = result.error && result.error.code;
      console.warn(`${logPrefix} Device send failed:`, code);
      if (INVALID_FCM_ERRORS.includes(code)) {
        cleanup.push(batch[index].ref.update({ active: false, fcmToken: FV.delete(), lastTokenUpdate: FV.serverTimestamp() }));
      }
    });
    await Promise.allSettled(cleanup);
  }
  console.log(`${logPrefix} Multidevice result:`, { uid, successCount, failureCount });
  return { successCount, failureCount };
}

async function deliverORONotification(notificationId, data) {
  const recipientUid = data.toUserId || data.userId || data.recipientId || data.receiverId || data.toUid;
  if (typeof recipientUid !== "string" || !recipientUid.trim()) {
    console.warn("[ORO-FCM] Recipient UID hin jiru:", notificationId);
    return;
  }
  const senderId = data.fromUserId || data.senderId || data.fromUid || "";
  if (senderId && senderId === recipientUid) return;

  const type = String(data.type || "general").toLowerCase().trim();
  if (!(await isNotificationAllowedForUser(recipientUid, type))) {
    console.info("[ORO-FCM] Blocked by notification settings:", { notificationId, recipientUid, type });
    return;
  }

  const title = getNotificationTitle(type);
  const body = getNotificationBody(data);
  const url = getSafeNotificationUrl(data.url || data.link);

  const message = {
    notification: { title, body },
    data: { title, body, type, notificationId: String(notificationId), url, link: url, senderId: String(senderId), recipientUid: String(recipientUid) },
    android: { priority: "high", notification: { channelId: "oro_notifications", sound: "default", defaultVibrateTimings: true } },
    webpush: {
      headers: { Urgency: "high", TTL: "86400" },
      notification: { title, body, icon: "/icon(1).png", badge: "/icon(1).png", tag: String(notificationId), renotify: true },
      fcmOptions: { link: APP_ORIGIN + url },
    },
  };
  return sendToUserDevices(recipientUid, message, "[ORO-FCM]");
}

exports.sendORONotification = onDocumentCreated(
  { document: "notifications/{notificationId}", region: REGION, retry: true },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) return;
    const notificationId = event.params.notificationId;
    const data = snapshot.data();
    if (!data) return;

    if (isStaleEvent(event, 30 * 60 * 1000)) {
      console.warn("[ORO-FCM] Stale event skipped:", notificationId);
      return;
    }
    if (!(await claimNotificationDelivery(notificationId))) {
      console.log("[ORO-FCM] Already processing or sent:", notificationId);
      return;
    }
    try {
      await deliverORONotification(notificationId, data);
      await completeNotificationDelivery(notificationId);
    } catch (error) {
      await failNotificationDelivery(notificationId, error);
      console.error("[ORO-FCM] Trigger failed:", notificationId, error);
      throw error;
    }
  }
);

/* =====================================================
   4. INCOMING CALL PUSH
===================================================== */

exports.sendIncomingCallNotification = onDocumentCreated(
  { document: "calls/{roomID}", region: REGION, memory: "256MiB", timeoutSeconds: 60, retry: true },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) return;
    const call = snapshot.data();
    const roomID = event.params.roomID;

    // Bilbilli ega 90s oli ta'e push gaaffii hin qabu.
    if (isStaleEvent(event, 90 * 1000)) {
      console.warn("[ORO-CALL] Stale call skipped:", roomID);
      return;
    }
    if (
      !call || call.status !== "calling" || !roomID ||
      typeof call.callerID !== "string" || typeof call.receiverID !== "string" ||
      call.callerID === call.receiverID || !["voice", "video"].includes(call.type)
    ) {
      console.warn("[ORO-CALL] Invalid call document:", roomID);
      return;
    }
    if (
      !Array.isArray(call.participantIDs) ||
      !call.participantIDs.includes(call.callerID) || !call.participantIDs.includes(call.receiverID)
    ) {
      console.warn("[ORO-CALL] Invalid participants:", roomID);
      return;
    }

    const receiverUID = call.receiverID;
    if (!(await isNotificationAllowedForUser(receiverUID, "incoming_call"))) {
      console.info("[ORO-CALL] Blocked by settings:", { roomID, receiverUID });
      return;
    }

    const deliveryID = `incoming-call-${roomID}`;
    if (!(await claimNotificationDelivery(deliveryID))) {
      console.info("[ORO-CALL] Already processing or sent:", roomID);
      return;
    }

    const isVideo = call.type === "video";
    const title = isVideo ? "ORO-CONNECT 📹" : "ORO-CONNECT 📞";
    const body = isVideo ? "Bilbila viidiyoo siif bilbileera." : "Bilbila sagalee siif bilbileera.";

    const message = {
      data: {
        title, body, type: "incoming_call", roomID: String(roomID), callType: isVideo ? "video" : "voice",
        link: `call:${roomID}`, url: `call:${roomID}`, senderId: String(call.callerID), recipientUid: String(receiverUID),
      },
      android: { priority: "high", ttl: 60000 },
      webpush: { headers: { Urgency: "high", TTL: "60" } },
    };

    try {
      await sendToUserDevices(receiverUID, message, "[ORO-CALL]");
      await completeNotificationDelivery(deliveryID);
    } catch (error) {
      await failNotificationDelivery(deliveryID, error);
      console.error("[ORO-CALL] FCM failed:", { roomID, receiverUID, code: error.code, message: error.message });
      throw error;
    }
  }
);

/* =====================================================
   5. AUTO DELETE EXPIRED MESSAGES
   Index: collectionGroup messages (autoDeleteScope ASC, expiresAt ASC) → firestore.indexes.json
===================================================== */

exports.autoDeleteExpiredMessages = onSchedule(
  { schedule: "every 15 minutes", timeZone: "Africa/Addis_Ababa", region: REGION, memory: "256MiB", timeoutSeconds: 120, maxInstances: 1 },
  async () => {
    const now = Timestamp.now();
    let totalDeleted = 0, batchesProcessed = 0;
    try {
      while (batchesProcessed < 5) {
        const snapshot = await db.collectionGroup("messages")
          .where("autoDeleteScope", "==", "chat-message")
          .where("expiresAt", "<=", now)
          .orderBy("expiresAt", "asc")
          .limit(400)
          .get();
        if (snapshot.empty) break;
        const batch = db.batch();
        snapshot.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        totalDeleted += snapshot.size;
        batchesProcessed++;
        if (snapshot.size < 400) break;
      }
      console.log("[ORO-AUTO-DELETE] Completed:", { totalDeleted, batchesProcessed, checkedAt: now.toDate().toISOString() });
    } catch (error) {
      console.error("[ORO-AUTO-DELETE] Failed:", error);
      throw error;
    }
  }
);

/* =====================================================
   6. BUSINESS ACCOUNT ADMIN REVIEW
===================================================== */

exports.reviewOROBusinessApplication = onCall(CALLABLE, async (request) => {
  const reviewerUid = requireAdmin(request);
  const { uid, decision, reason } = request.data || {};

  if (typeof uid !== "string" || uid.trim().length < 1 || uid.length > 128 || uid.includes("/")) {
    throw new HttpsError("invalid-argument", "User UID sirrii galchi.");
  }
  if (!["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Murtiin approve ykn reject ta'uu qaba.");
  }
  if (reason !== undefined && (typeof reason !== "string" || reason.length > 500)) {
    throw new HttpsError("invalid-argument", "Sababni murtii hanga arfii 500 qofa ta'uu qaba.");
  }
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  const applicationRef = db.collection("businessApplications").doc(uid);
  const userRef = db.collection("users").doc(uid);

  try {
    const result = await db.runTransaction(async (tx) => {
      const [applicationSnapshot, userSnapshot] = await Promise.all([tx.get(applicationRef), tx.get(userRef)]);
      if (!applicationSnapshot.exists) throw new HttpsError("not-found", "Business application hin argamne.");
      if (!userSnapshot.exists) throw new HttpsError("not-found", "User profile hin argamne.");
      const application = applicationSnapshot.data();
      if (application.ownerUid !== uid) throw new HttpsError("permission-denied", "Application abbaa isaa waliin wal hin simu.");
      if (application.status !== "pending") throw new HttpsError("failed-precondition", "Application kun duraan ilaalameera.");

      const now = FV.serverTimestamp();
      if (decision === "approve") {
        tx.update(applicationRef, { status: "approved", reviewedBy: reviewerUid, reviewedAt: now, updatedAt: now, rejectionReason: FV.delete() });
        tx.update(userRef, {
          businessAccount: {
            status: "approved", verified: true, applicationId: uid,
            businessName: application.businessName, category: application.category,
            website: application.website || "", description: application.description || "",
            verifiedAt: now, verifiedBy: reviewerUid,
          },
        });
        return { success: true, status: "approved", uid };
      }
      tx.update(applicationRef, { status: "rejected", reviewedBy: reviewerUid, reviewedAt: now, updatedAt: now, rejectionReason: cleanReason || "Application hin mirkanoofne." });
      return { success: true, status: "rejected", uid };
    });
    console.log("[ORO-BUSINESS] Application reviewed:", { uid, decision, reviewerUid });
    return result;
  } catch (error) {
    console.error("[ORO-BUSINESS] Review failed:", { uid, reviewerUid, error: error.message });
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Business application ilaaluu hin dandeenye.");
  }
});

/* =====================================================
   7. UNIVERSAL SEARCH (users, posts, videos, stories, comments, ads)
===================================================== */

const ORO_SEARCH_COLLECTION = "oroSearchIndex";
const ORO_SEARCH_LIMIT = 60;
const ORO_SEARCH_CANDIDATE_LIMIT = 300;
const ORO_SEARCH_MIN_LENGTH = 2;
const ORO_SEARCH_MAX_LENGTH = 100;
const ORO_SEARCH_BATCH_SIZE = 400;

function oroNormalizeSearchText(value) {
  return String(value || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^\p{L}\p{N}_\s]/gu, " ").replace(/\s+/g, " ").trim();
}

function oroCreateSearchTokens(value) {
  const normalized = oroNormalizeSearchText(value);
  const words = normalized.split(/\s+/).filter((w) => w.length >= 2);
  const tokens = new Set();
  for (const word of words) {
    const max = Math.min(word.length, 24);
    for (let i = 2; i <= max; i++) tokens.add(word.slice(0, i));
  }
  return { normalized, words, tokens: [...tokens].slice(0, 400) };
}

function oroSafeString(value, maxLength = 500) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function oroIsPrivate(data = {}) {
  const privateValues = ["private", "only_me", "only-me", "friends", "followers"];
  const values = [data.privacy, data.profileVisibility, data.accountPrivacy];
  return data.isPrivate === true || data.private === true ||
    values.some((v) => privateValues.includes(String(v || "").toLowerCase().trim()));
}

function oroToMillis(v) {
  if (!v) return NaN;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  if (typeof v === "string") return new Date(v).getTime();
  return NaN;
}

function oroIsStoryExpired(data = {}) {
  const created = oroToMillis(data.createdAt);
  const expiresAt = data.expiresAt || data.expriesAt || (Number.isFinite(created) ? created + 86400000 : null); // `expriesAt` = typo duraanii (compat)
  if (!expiresAt) return true;
  const expiry = oroToMillis(expiresAt);
  return !Number.isFinite(expiry) || expiry <= Date.now();
}

function oroGetSourceCollection(kind) {
  return { user: "users", post: "posts", video: "videos", story: "stories", ad: "ads" }[kind] || null;
}

function oroCommentIndexId(postId, commentId) {
  return `comment_${Buffer.from(postId).toString("base64url")}.${Buffer.from(commentId).toString("base64url")}`;
}

function oroBuildSearchDocument(kind, id, data = {}) {
  const ownerUid = kind === "user" ? id : (data.userId || data.uid || data.ownerUid || data.createdBy || "");
  if (typeof ownerUid !== "string" || !ownerUid.trim()) return null;
  if (oroIsPrivate(data)) return null;

  let title = "", snippet = "", mediaUrl = "", searchableText = "";

  if (kind === "user") {
    title = data.userName || data.name || data.displayName || data.username || "ORO User";
    searchableText = [data.name, data.nameLower, data.userName, data.userNameLower, data.username, data.usernameLower,
      data.displayName, data.bio, data.location, data.job, data.education, data.university, data.major].filter(Boolean).join(" ");
    snippet = data.bio || data.location || "ORO-CONNECT user";
    mediaUrl = data.userPic || data.photoURL || data.profilePic || data.profilePhoto || "";
  } else if (kind === "post") {
    if (data.privacy !== "public" || data.status !== "active") return null;
    title = "Post";
    searchableText = [data.caption, data.text, data.content, data.description, ...(Array.isArray(data.hashtags) ? data.hashtags : [])].filter(Boolean).join(" ");
    snippet = data.caption || data.text || data.content || "";
    mediaUrl = data.mediaURL || data.mediaUrl || data.imageURL || data.imageUrl || "";
  } else if (kind === "video") {
    if (data.privacy !== "public" || data.status !== "active") return null;
    title = "Video";
    searchableText = [data.caption, data.text, data.description, data.content].filter(Boolean).join(" ");
    snippet = data.caption || data.description || data.text || "";
    mediaUrl = data.mediaURL || data.mediaUrl || data.videoUrl || data.videoURL || "";
  } else if (kind === "story") {
    if ((data.status && data.status !== "active") || oroIsStoryExpired(data)) return null;
    title = "Story";
    searchableText = [data.caption, data.text, data.description].filter(Boolean).join(" ");
    snippet = data.caption || data.text || "";
    mediaUrl = data.mediaURL || data.mediaUrl || "";
  } else if (kind === "comment") {
    if (data.status === "deleted" || data.deleted === true || data.isDeleted === true || data.hidden === true) return null;
    title = "Comment";
    searchableText = [data.text, data.content, data.comment, data.message].filter(Boolean).join(" ");
    snippet = data.text || data.content || data.comment || data.message || "";
  } else if (kind === "ad") {
    if (data.status !== "approved" || (data.privacy && String(data.privacy).toLowerCase().trim() !== "public")) return null;
    title = data.title || data.adTitle || data.businessName || "Advertisement";
    searchableText = [data.title, data.adTitle, data.description, data.caption, data.businessName, data.category].filter(Boolean).join(" ");
    snippet = data.description || data.caption || "";
    mediaUrl = data.imageUrl || data.imageURL || data.mediaUrl || "";
  } else {
    return null;
  }

  const tokenData = oroCreateSearchTokens(`${title} ${searchableText}`);
  if (!tokenData.tokens.length) return null;

  const createdAt = data.createdAt && typeof data.createdAt.toMillis === "function" ? data.createdAt : Timestamp.now();

  return {
    kind, sourceId: id, ownerUid,
    title: oroSafeString(title, 150),
    snippet: oroSafeString(snippet, 500),
    mediaUrl: oroSafeString(mediaUrl, 2000),
    normalizedText: tokenData.normalized,
    searchTokens: tokenData.tokens,
    createdAt,
    isSearchable: true,
    indexedAt: FV.serverTimestamp(),
  };
}

/** createdAt/indexedAt malee wal-bira qabuun: jijjiirama hin qabne yoo ta'e barreeffama hin goonu (users doc lastSeen kkf). */
function oroSameIndex(a, b) {
  const keys = ["kind", "sourceId", "ownerUid", "title", "snippet", "mediaUrl", "normalizedText"];
  return keys.every((k) => a[k] === b[k]) && a.searchTokens.join("|") === b.searchTokens.join("|");
}

async function oroSyncSearchIndex(kind, id, change) {
  const indexRef = db.collection(ORO_SEARCH_COLLECTION).doc(`${kind}_${id}`);
  const after = change && change.after;
  const before = change && change.before;

  if (!after || !after.exists) { await indexRef.delete(); return; }

  const next = oroBuildSearchDocument(kind, id, after.data() || {});
  if (!next) { await indexRef.delete(); return; }

  if (before && before.exists) {
    const prev = oroBuildSearchDocument(kind, id, before.data() || {});
    if (prev && oroSameIndex(prev, next)) return;
  }
  await indexRef.set(next);
}

const SEARCH_TRIGGER = { region: REGION, retry: true };
const guardStale = (event) => isStaleEvent(event, 60 * 60 * 1000);

exports.indexOROUserForSearch = onDocumentWritten({ ...SEARCH_TRIGGER, document: "users/{uid}" }, async (event) => {
  if (guardStale(event)) return;
  await oroSyncSearchIndex("user", event.params.uid, event.data);
});
exports.indexOROPostForSearch = onDocumentWritten({ ...SEARCH_TRIGGER, document: "posts/{postId}" }, async (event) => {
  if (guardStale(event)) return;
  await oroSyncSearchIndex("post", event.params.postId, event.data);
});
exports.indexOROVideoForSearch = onDocumentWritten({ ...SEARCH_TRIGGER, document: "videos/{videoId}" }, async (event) => {
  if (guardStale(event)) return;
  await oroSyncSearchIndex("video", event.params.videoId, event.data);
});
exports.indexOROStoryForSearch = onDocumentWritten({ ...SEARCH_TRIGGER, document: "stories/{storyId}" }, async (event) => {
  if (guardStale(event)) return;
  await oroSyncSearchIndex("story", event.params.storyId, event.data);
});
exports.indexOROAdForSearch = onDocumentWritten({ ...SEARCH_TRIGGER, document: "ads/{adId}" }, async (event) => {
  if (guardStale(event)) return;
  await oroSyncSearchIndex("ad", event.params.adId, event.data);
});

exports.indexOROCommentForSearch = onDocumentWritten(
  { ...SEARCH_TRIGGER, document: "posts/{postId}/comments/{commentId}" },
  async (event) => {
    if (guardStale(event)) return;
    const { postId, commentId } = event.params;
    const indexRef = db.collection(ORO_SEARCH_COLLECTION).doc(oroCommentIndexId(postId, commentId));
    const snapshot = event.data && event.data.after;

    if (!snapshot || !snapshot.exists) { await indexRef.delete(); return; }

    const postSnapshot = await db.collection("posts").doc(postId).get();
    const post = postSnapshot.exists ? postSnapshot.data() || {} : null;
    if (!post || post.privacy !== "public" || post.status !== "active") { await indexRef.delete(); return; }

    const next = oroBuildSearchDocument("comment", commentId, snapshot.data() || {});
    if (!next) { await indexRef.delete(); return; }

    const before = event.data.before;
    if (before && before.exists) {
      const prev = oroBuildSearchDocument("comment", commentId, before.data() || {});
      if (prev && oroSameIndex(prev, next)) return;
    }
    await indexRef.set({ ...next, parentPostId: postId, sourcePath: `posts/${postId}/comments/${commentId}` });
  }
);

function oroIsBlocked(searcherData, ownerData, ownerUid, searcherUid) {
  if (ownerUid === searcherUid) return false;
  const list = (d) => [...(Array.isArray(d.blockedUsers) ? d.blockedUsers : []), ...(Array.isArray(d.blockedBy) ? d.blockedBy : [])];
  return list(searcherData).includes(ownerUid) || list(ownerData).includes(searcherUid);
}

async function oroGetAll(refs) {
  const out = [];
  for (let i = 0; i < refs.length; i += 100) out.push(...(await db.getAll(...refs.slice(i, i + 100))));
  return out;
}

exports.searchOROContent = onCall({ ...CALLABLE, timeoutSeconds: 60, memory: "512MiB" }, async (request) => {
  const uid = requireAuth(request);
  const rawQuery = request.data && request.data.query;
  if (typeof rawQuery !== "string" || rawQuery.length > ORO_SEARCH_MAX_LENGTH) {
    throw new HttpsError("invalid-argument", "Search query sirrii miti.");
  }
  const normalized = oroNormalizeSearchText(rawQuery);
  if (normalized.length < ORO_SEARCH_MIN_LENGTH) return { success: true, results: [], total: 0 };

  const queryWords = [...new Set(normalized.split(/\s+/).filter((w) => w.length >= 2).map((w) => w.slice(0, 24)))].slice(0, 10);
  if (!queryWords.length) return { success: true, results: [], total: 0 };

  await throttle(uid, "search", 30);

  try {
    const indexSnapshot = await db.collection(ORO_SEARCH_COLLECTION)
      .where("searchTokens", "array-contains-any", queryWords)
      .limit(ORO_SEARCH_CANDIDATE_LIMIT).get();

    const candidates = indexSnapshot.docs
      .map((d) => ({ ...d.data(), indexId: d.id }))
      .filter((item) => {
        if (item.isSearchable !== true || !item.sourceId || !item.ownerUid) return false;
        const tokens = Array.isArray(item.searchTokens) ? item.searchTokens : [];
        return queryWords.every((w) => tokens.includes(w));
      });
    if (!candidates.length) return { success: true, results: [], total: 0 };

    const sourceRefs = candidates.map((item) => {
      if (item.kind === "comment") {
        return typeof item.sourcePath === "string" && /^posts\/[^/]+\/comments\/[^/]+$/.test(item.sourcePath) ? db.doc(item.sourcePath) : null;
      }
      const c = oroGetSourceCollection(item.kind);
      return c ? db.collection(c).doc(item.sourceId) : null;
    });
    const validIndexes = [];
    sourceRefs.forEach((r, i) => { if (r) validIndexes.push(i); });
    const sourceSnapshots = await oroGetAll(validIndexes.map((i) => sourceRefs[i]));

    // Caches: user fi parent post al-tokko dubbifamu (N+1 hir'isa)
    const userCache = new Map();
    const postCache = new Map();
    const ownerIds = [...new Set(candidates.map((i) => i.ownerUid).filter(Boolean)), uid];
    (await oroGetAll(ownerIds.map((o) => db.collection("users").doc(o)))).forEach((s) => userCache.set(s.id, s.exists ? s.data() || {} : null));
    const getUser = async (id) => {
      if (!userCache.has(id)) { const s = await db.collection("users").doc(id).get(); userCache.set(id, s.exists ? s.data() || {} : null); }
      return userCache.get(id);
    };
    const getPost = async (id) => {
      if (!postCache.has(id)) { const s = await db.collection("posts").doc(id).get(); postCache.set(id, s.exists ? s.data() || {} : null); }
      return postCache.get(id);
    };
    const myData = userCache.get(uid) || {};

    const results = [];

    for (let pos = 0; pos < validIndexes.length; pos++) {
      const item = candidates[validIndexes[pos]];
      const source = sourceSnapshots[pos];
      if (!source || !source.exists) continue;
      const data = source.data() || {};
      if (oroIsPrivate(data)) continue;

      const ownerUid = item.kind === "user" ? source.id : (data.userId || data.uid || data.ownerUid || data.createdBy || item.ownerUid);
      if (!ownerUid) continue;

      const ownerData = userCache.has(ownerUid) ? userCache.get(ownerUid) : await getUser(ownerUid);
      if (!ownerData) continue; // Abbaan isaa hin jiru
      if (oroIsBlocked(myData, ownerData, ownerUid, uid)) continue;

      // Mul'ata ammaa: post/video public+active. Story/ad rule isaanii oroBuildSearchDocument keessa jira.
      if (["post", "video"].includes(item.kind) && (data.privacy !== "public" || data.status !== "active")) continue;

      if (item.kind === "comment") {
        if (!item.parentPostId) continue;
        const parent = await getPost(item.parentPostId);
        if (!parent || parent.privacy !== "public" || parent.status !== "active" || oroIsPrivate(parent)) continue;
        const parentOwnerUid = parent.userId || parent.uid || parent.ownerUid || "";
        if (!parentOwnerUid) continue;
        const parentOwner = await getUser(parentOwnerUid);
        if (!parentOwner || oroIsBlocked(myData, parentOwner, parentOwnerUid, uid)) continue;
      }

      const current = oroBuildSearchDocument(item.kind, source.id, data);
      if (!current) continue;

      const currentWords = current.normalizedText.split(/\s+/);
      if (!queryWords.every((w) => currentWords.some((t) => t.startsWith(w)))) continue;

      results.push({
        id: source.id,
        kind: item.kind,
        ownerUid,
        parentPostId: item.kind === "comment" ? item.parentPostId || null : null,
        title: item.kind === "user" ? (data.userName || data.name || data.displayName || "ORO User") : current.title,
        ownerName: oroSafeString(ownerData.userName || ownerData.name || ownerData.displayName || "ORO User", 150),
        ownerPic: oroSafeString(ownerData.userPic || ownerData.photoURL || ownerData.profilePic || "", 2000),
        snippet: current.snippet,
        mediaUrl: current.mediaUrl,
        createdAt: current.createdAt && typeof current.createdAt.toMillis === "function" ? current.createdAt.toMillis() : 0,
      });
    }

    results.sort((a, b) => {
      const ae = oroNormalizeSearchText(a.title) === normalized ? 1 : 0;
      const be = oroNormalizeSearchText(b.title) === normalized ? 1 : 0;
      if (ae !== be) return be - ae;
      const au = a.kind === "user" ? 1 : 0, bu = b.kind === "user" ? 1 : 0;
      if (au !== bu) return bu - au;
      return b.createdAt - a.createdAt;
    });

    return { success: true, results: results.slice(0, ORO_SEARCH_LIMIT), total: Math.min(results.length, ORO_SEARCH_LIMIT) };
  } catch (error) {
    console.error("[ORO-SEARCH] Search failed:", { uid, query: normalized, code: error.code, message: error.message });
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Barbaacha yeroo ammaa raawwachuun hin danda'amne.");
  }
});

/* ---------------- Admin: rebuild search index ---------------- */

async function rebuildCollection(collectionName, kind) {
  let last = null, scanned = 0, indexed = 0, deleted = 0;
  for (;;) {
    let q = db.collection(collectionName).orderBy(admin.firestore.FieldPath.documentId()).limit(ORO_SEARCH_BATCH_SIZE);
    if (last) q = q.startAfter(last);
    const snapshot = await q.get();
    if (snapshot.empty) break;
    const batch = db.batch();
    for (const d of snapshot.docs) {
      const doc = oroBuildSearchDocument(kind, d.id, d.data());
      const ref = db.collection(ORO_SEARCH_COLLECTION).doc(`${kind}_${d.id}`);
      if (doc) { batch.set(ref, doc); indexed++; } else { batch.delete(ref); deleted++; }
      scanned++;
    }
    await batch.commit();
    last = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < ORO_SEARCH_BATCH_SIZE) break;
  }
  return { scanned, indexed, deleted };
}

async function rebuildComments() {
  let last = null, scanned = 0, indexed = 0, skipped = 0;
  for (;;) {
    let q = db.collectionGroup("comments").orderBy(admin.firestore.FieldPath.documentId()).limit(ORO_SEARCH_BATCH_SIZE);
    if (last) q = q.startAfter(last);
    const snapshot = await q.get();
    if (snapshot.empty) break;

    const valid = [];
    for (const c of snapshot.docs) {
      const p = c.ref.path.split("/");
      if (p.length !== 4 || p[0] !== "posts" || p[2] !== "comments") { skipped++; continue; }
      valid.push({ doc: c, postRef: c.ref.parent.parent, postId: p[1] });
    }
    const postMap = new Map();
    (await oroGetAll(valid.map((v) => v.postRef))).forEach((s) => { if (s.exists) postMap.set(s.ref.path, s.data() || {}); });

    const batch = db.batch();
    for (const v of valid) {
      scanned++;
      const post = postMap.get(v.postRef.path);
      if (!post || post.privacy !== "public" || post.status !== "active") { skipped++; continue; }
      const doc = oroBuildSearchDocument("comment", v.doc.id, v.doc.data() || {});
      if (!doc) { skipped++; continue; }
      batch.set(db.collection(ORO_SEARCH_COLLECTION).doc(oroCommentIndexId(v.postId, v.doc.id)), { ...doc, parentPostId: v.postId, sourcePath: v.doc.ref.path });
      indexed++;
    }
    await batch.commit();
    last = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < ORO_SEARCH_BATCH_SIZE) break;
  }
  return { scanned, indexed, skipped };
}

exports.rebuildOROSearchIndex = onCall({ ...CALLABLE, timeoutSeconds: 540, memory: "1GiB" }, async (request) => {
  requireAdmin(request);
  const report = {};
  try {
    for (const [name, kind] of [["users", "user"], ["posts", "post"], ["videos", "video"], ["stories", "story"], ["ads", "ad"]]) {
      report[name] = await rebuildCollection(name, kind);
    }
    report.comments = await rebuildComments();
    return { success: true, report };
  } catch (error) {
    console.error("[ORO-SEARCH] Rebuild failed:", error);
    throw new HttpsError("internal", "Search index haaromsuun hin milkoofne.");
  }
});

exports.oroSearchHealth = onCall({ ...CALLABLE, timeoutSeconds: 15, memory: "256MiB" }, async (request) => {
  requireAuth(request);
  try {
    const snapshot = await db.collection(ORO_SEARCH_COLLECTION).limit(1).get();
    return { success: true, function: "searchOROContent", region: REGION, indexCollection: ORO_SEARCH_COLLECTION, indexHasDocuments: !snapshot.empty };
  } catch (error) {
    console.error("[ORO-SEARCH-HEALTH]", error);
    throw new HttpsError("internal", "Search health check hin milkoofne.");
  }
});

/* =====================================================
   8. ORO-MONETIZATION (constants ORO-MONETIZATION.js client waliin wal-qixa)
   Barreeffi hundi Admin SDK; Firestore rules client write dhorka.
===================================================== */

const GIFTS = { heart: 10, star: 50, diamond: 200, special: 1000 };
const PACKAGES = { p100: { coins: 100, etb: 50 }, p500: { coins: 500, etb: 240 }, p1000: { coins: 1000, etb: 450 } };
const PROVIDERS = ["telebirr", "cbe_birr", "mpesa"];
const PAYOUT_METHODS = [...PROVIDERS, "bank"];
const PREMIUM_COINS = 300;
const PREMIUM_DAYS = 30;
const MIN_PAYOUT = 1000;
const VIEW_MIN_SECONDS = 10;
const CREATOR_SHARE = 0.7;       // murteessaa: creator 70%, platform 30%
const COINS_PER_1000_VIEWS = 5;  // murteessaa
const ETB_PER_COIN = 0.45;       // murteessaa

const walletRef = (uid) => db.doc(`wallets/${uid}`);
const ledgerRef = (id) => db.doc(`ledger/${id}`);
const readCoins = (snap, field = "coins") => (snap.exists ? Number(snap.data()[field] || 0) : 0);

function idemKey(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(v)) throw new HttpsError("invalid-argument", "Invalid idempotency key");
  return v;
}
function validDocId(v, label) {
  if (typeof v !== "string" || !v || v.length > 150 || v.includes("/")) throw new HttpsError("invalid-argument", `Invalid ${label}`);
  return v;
}

exports.sendGift = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const { creatorId, giftType } = req.data || {};
  const key = idemKey(req.data && req.data.idempotencyKey);
  const price = GIFTS[giftType];
  if (!price) throw new HttpsError("invalid-argument", "Invalid gift");
  validDocId(creatorId, "creator");
  if (creatorId === uid) throw new HttpsError("failed-precondition", "Cannot gift yourself");
  await throttle(uid, "gift", 30);

  const lref = ledgerRef(`gift_${uid}_${key}`);
  await db.runTransaction(async (tx) => {
    const [l, creator, w] = await Promise.all([tx.get(lref), tx.get(db.doc(`users/${creatorId}`)), tx.get(walletRef(uid))]);
    if (l.exists) return; // idempotent
    if (!creator.exists) throw new HttpsError("not-found", "Creator not found");
    if (readCoins(w) < price) throw new HttpsError("failed-precondition", "Insufficient ORO Coins");
    const creatorCoins = Math.floor(price * CREATOR_SHARE);
    tx.set(walletRef(uid), { coins: FV.increment(-price), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(walletRef(creatorId), { earningsCoins: FV.increment(creatorCoins), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(lref, { type: "gift", from: uid, to: creatorId, giftType, coins: price, creatorCoins, createdAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

exports.unlockPaidContent = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const postId = validDocId(req.data && req.data.postId, "post");
  idemKey(req.data && req.data.idempotencyKey);
  await throttle(uid, "unlock", 30);

  const uref = db.doc(`unlocks/${uid}_${postId}`);
  await db.runTransaction(async (tx) => {
    const [u, p, w] = await Promise.all([tx.get(uref), tx.get(db.doc(`posts/${postId}`)), tx.get(walletRef(uid))]);
    if (u.exists) return;
    if (!p.exists) throw new HttpsError("not-found", "Post not found");
    const d = p.data(), price = d.priceCoins, author = d.userId || d.uid;
    if (d.paid !== true || !Number.isInteger(price) || price < 1 || !author) throw new HttpsError("failed-precondition", "Post is not paid");
    if (author === uid) throw new HttpsError("failed-precondition", "Cannot unlock own post");
    if (readCoins(w) < price) throw new HttpsError("failed-precondition", "Insufficient ORO Coins");
    const creatorCoins = Math.floor(price * CREATOR_SHARE);
    tx.set(walletRef(uid), { coins: FV.increment(-price), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(walletRef(author), { earningsCoins: FV.increment(creatorCoins), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(uref, { userId: uid, postId, coins: price, createdAt: FV.serverTimestamp() });
    tx.set(ledgerRef(`unlock_${uid}_${postId}`), { type: "unlock", from: uid, to: author, postId, coins: price, creatorCoins, createdAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

exports.recordQualifiedView = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const postId = validDocId(req.data && req.data.postId, "post");
  const watched = req.data && req.data.watchedSeconds;
  if (!Number.isFinite(watched) || watched < VIEW_MIN_SECONDS) return { counted: false };
  await throttle(uid, "view", 60);

  const vref = db.doc(`views/${uid}_${postId}`);
  const counted = await db.runTransaction(async (tx) => {
    const [v, p] = await Promise.all([tx.get(vref), tx.get(db.doc(`posts/${postId}`))]);
    if (v.exists || !p.exists) return false;
    const author = p.data().userId || p.data().uid;
    if (!author || author === uid) return false;
    const sref = db.doc(`viewStats/${author}`);
    const s = await tx.get(sref);
    const pending = (s.exists ? Number(s.data().pending || 0) : 0) + 1;
    const credit = Math.floor(pending / 1000) * COINS_PER_1000_VIEWS;
    tx.set(vref, { userId: uid, postId, authorId: author, createdAt: FV.serverTimestamp() });
    tx.set(sref, { pending: pending % 1000, total: FV.increment(1), updatedAt: FV.serverTimestamp() }, { merge: true });
    if (credit > 0) tx.set(walletRef(author), { earningsCoins: FV.increment(credit), updatedAt: FV.serverTimestamp() }, { merge: true });
    return true;
  });
  return { counted };
});

exports.createTopupIntent = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const { packageId, provider } = req.data || {};
  const key = idemKey(req.data && req.data.idempotencyKey);
  const pkg = PACKAGES[packageId];
  if (!pkg || !PROVIDERS.includes(provider)) throw new HttpsError("invalid-argument", "Invalid package");
  await throttle(uid, "topup", 10);

  const ref = db.doc(`topups/${uid}_${key}`);
  const s = await ref.get();
  if (!s.exists) {
    await ref.set({ userId: uid, packageId, provider, coins: pkg.coins, amountEtb: pkg.etb, status: "pending", createdAt: FV.serverTimestamp() });
  }
  // paymentUrl: gateway (Chapa/Telebirr API) yoo itti hidhame asitti deebisi; amma manual receipt.
  return { reference: ref.id, amountEtb: s.exists ? s.data().amountEtb : pkg.etb };
});

exports.submitTopupReceipt = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const { reference, providerTxId } = req.data || {};
  if (typeof reference !== "string" || !reference.startsWith(`${uid}_`) || reference.includes("/")) throw new HttpsError("permission-denied", "Not your top-up");
  if (typeof providerTxId !== "string" || !/^[A-Za-z0-9]{6,40}$/.test(providerTxId)) throw new HttpsError("invalid-argument", "Invalid transaction id");
  await throttle(uid, "receipt", 10);

  await db.runTransaction(async (tx) => {
    const ref = db.doc(`topups/${reference}`), txRef = db.doc(`txids/${providerTxId.toUpperCase()}`);
    const [t, used] = await Promise.all([tx.get(ref), tx.get(txRef)]);
    if (!t.exists || t.data().userId !== uid) throw new HttpsError("not-found", "Top-up not found");
    if (t.data().status !== "pending") throw new HttpsError("failed-precondition", "Already submitted");
    if (used.exists) throw new HttpsError("already-exists", "Transaction ID already used");
    tx.set(txRef, { topup: ref.id, userId: uid, createdAt: FV.serverTimestamp() });
    tx.update(ref, { status: "review", providerTxId, submittedAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

exports.adminApproveTopup = onCall(CALLABLE, async (req) => {
  const adminUid = requireAdmin(req);
  const { reference, approve } = req.data || {};
  validDocId(reference, "reference");
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`topups/${reference}`), t = await tx.get(ref);
    if (!t.exists || t.data().status !== "review") throw new HttpsError("failed-precondition", "Not in review");
    const d = t.data();
    if (approve !== true) { tx.update(ref, { status: "rejected", reviewedBy: adminUid, reviewedAt: FV.serverTimestamp() }); return; }
    tx.set(walletRef(d.userId), { coins: FV.increment(d.coins), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.update(ref, { status: "approved", reviewedBy: adminUid, reviewedAt: FV.serverTimestamp() });
    tx.set(ledgerRef(`topup_${reference}`), { type: "topup", from: "platform", to: d.userId, coins: d.coins, createdAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

exports.subscribePremium = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const key = idemKey(req.data && req.data.idempotencyKey);
  await throttle(uid, "premium", 5);

  const lref = ledgerRef(`premium_${uid}_${key}`);
  await db.runTransaction(async (tx) => {
    const [l, w, s] = await Promise.all([tx.get(lref), tx.get(walletRef(uid)), tx.get(db.doc(`subscriptions/${uid}`))]);
    if (l.exists) return;
    if (readCoins(w) < PREMIUM_COINS) throw new HttpsError("failed-precondition", "Insufficient ORO Coins");
    const cur = s.exists && s.data().expiresAt ? s.data().expiresAt.toMillis() : 0;
    const expires = Math.max(Date.now(), cur) + PREMIUM_DAYS * 86400000;
    tx.set(walletRef(uid), { coins: FV.increment(-PREMIUM_COINS), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(db.doc(`subscriptions/${uid}`), { plan: "premium", expiresAt: Timestamp.fromMillis(expires), updatedAt: FV.serverTimestamp() });
    tx.set(lref, { type: "premium", from: uid, to: "platform", coins: PREMIUM_COINS, createdAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

exports.requestPayout = onCall(CALLABLE, async (req) => {
  const uid = requireAuth(req);
  const { coins, method, account } = req.data || {};
  const key = idemKey(req.data && req.data.idempotencyKey);
  if (!Number.isInteger(coins) || coins < MIN_PAYOUT || coins > 10000000) throw new HttpsError("invalid-argument", `Minimum ${MIN_PAYOUT} coins`);
  if (!PAYOUT_METHODS.includes(method)) throw new HttpsError("invalid-argument", "Invalid method");
  const okAcc = method === "bank" ? /^\d{6,20}$/.test(account || "") : /^(\+251|0)?[79]\d{8}$/.test(account || "");
  if (!okAcc) throw new HttpsError("invalid-argument", "Invalid account");
  await throttle(uid, "payout", 5);

  const pref = db.doc(`payouts/${uid}_${key}`);
  await db.runTransaction(async (tx) => {
    const [p, w] = await Promise.all([tx.get(pref), tx.get(walletRef(uid))]);
    if (p.exists) return;
    if (readCoins(w, "earningsCoins") < coins) throw new HttpsError("failed-precondition", "Insufficient earnings");
    tx.set(walletRef(uid), { earningsCoins: FV.increment(-coins), updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(pref, { userId: uid, coins, method, account, amountEtb: Math.floor(coins * ETB_PER_COIN), status: "pending", createdAt: FV.serverTimestamp() });
    tx.set(ledgerRef(`payout_${uid}_${key}`), { type: "payout", from: uid, to: "platform", coins, createdAt: FV.serverTimestamp() });
  });
  return { ok: true };
});

exports.adminSettlePayout = onCall(CALLABLE, async (req) => {
  const adminUid = requireAdmin(req);
  const { paid, note } = req.data || {};
  const payoutId = validDocId(req.data && req.data.payoutId, "payout");
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`payouts/${payoutId}`), p = await tx.get(ref);
    if (!p.exists || p.data().status !== "pending") throw new HttpsError("failed-precondition", "Not pending");
    if (paid === true) { tx.update(ref, { status: "paid", paidBy: adminUid, paidAt: FV.serverTimestamp() }); return; }
    tx.update(ref, { status: "rejected", note: String(note || "").slice(0, 200), paidBy: adminUid, paidAt: FV.serverTimestamp() });
    tx.set(walletRef(p.data().userId), { earningsCoins: FV.increment(p.data().coins), updatedAt: FV.serverTimestamp() }, { merge: true });
  });
  return { ok: true };
});
