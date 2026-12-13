"use strict";

const { onCall, HttpsError } =
    require("firebase-functions/v2/https");

const { onDocumentCreated } =
    require("firebase-functions/v2/firestore");

const { onSchedule } =
    require("firebase-functions/v2/scheduler");

const admin = require("firebase-admin");
const { getDatabaseWithUrl } = require("firebase-admin/database");

admin.initializeApp();

const db = admin.firestore();
const bucket = admin.storage().bucket("oro-connect-1f468.firebasestorage.app");
const rtdb = getDatabaseWithUrl("https://oro-connect-1f468-default-rtdb.firebaseio.com/", admin.app());

const REGION = "us-central1";
const DELETE_TIMEOUT = 540;
const INVALID_FCM_ERRORS = [
    "messaging/invalid-registration-token",
    "messaging/registration-token-not-registered"
];

/* =====================================================
   1. SUPABASE FIREBASE AUTH ROLE
===================================================== */

exports.ensureSupabaseRole = onCall(
    { region: REGION },
    async (request) => {
        if (!request.auth) {
            throw new HttpsError(
                "unauthenticated",
                "Dura account keessan seenaa."
            );
        }

        const uid = request.auth.uid;

        try {
            const userRecord = await admin.auth().getUser(uid);
            const existingClaims = userRecord.customClaims || {};

            if (existingClaims.role !== "authenticated") {
                await admin.auth().setCustomUserClaims(uid, {
                    ...existingClaims,
                    role: "authenticated"
                });
            }

            return {
                success: true,
                role: "authenticated"
            };
        } catch (error) {
            console.error(
                "[ORO-SUPABASE] Role assignment failed:",
                uid,
                error
            );

            throw new HttpsError(
                "internal",
                "Supabase authentication sirreessuun hin milkoofne."
            );
        }
    }
);

/* =====================================================
   2. DELETE HELPERS
===================================================== */

async function deleteQuery(queryRef) {
    let deleted = 0;

    while (true) {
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
    const [files] = await bucket.getFiles({ prefix });

    for (const file of files) {
        try {
            await file.delete();
        } catch (error) {
            if (error.code !== 404) throw error;
        }
    }
}

/* =====================================================
   3. DELETE MY ACCOUNT
===================================================== */

exports.deleteMyAccount = onCall(
    {
        region: REGION,
        timeoutSeconds: DELETE_TIMEOUT,
        memory: "1GiB"
    },
    async (request) => {
        if (!request.auth) {
            throw new HttpsError(
                "unauthenticated",
                "Dura account keessan seenaa."
            );
        }

        const uid = request.auth.uid;

        const authTime = Number(
            request.auth.token.auth_time || 0
        );

        const now = Math.floor(Date.now() / 1000);

        if (!authTime || now - authTime > 5 * 60) {
            throw new HttpsError(
                "failed-precondition",
                "Nageenyaaf irra deebi'anii seenuun barbaachisa."
            );
        }

        const userRef = db.collection("users").doc(uid);

        try {
            await deleteQuery(
                db.collection("posts").where("userId", "==", uid)
            );

            await deleteQuery(
                db.collection("stories").where("userId", "==", uid)
            );

            await deleteQuery(
                db.collection("videos").where("userId", "==", uid)
            );

            await deleteQuery(
                db.collection("calls").where("callerID", "==", uid)
            );

            await deleteQuery(
                db.collection("calls").where("receiverID", "==", uid)
            );

            await deleteQuery(
                db.collection("callLogs")
                    .where("participantIDs", "array-contains", uid)
            );

            await deleteQuery(
                db.collection("notifications")
                    .where("fromUserId", "==", uid)
            );

            await deleteQuery(
                db.collection("notifications")
                    .where("toUserId", "==", uid)
            );

            await deleteStoragePrefix(`users/${uid}/`);
            await deleteStoragePrefix(`profiles/${uid}/`);

            await rtdb.ref(`status/${uid}`).remove();

            await db.recursiveDelete(userRef);

            await admin.auth().deleteUser(uid);

            console.log("[ORO-DELETE] Account deleted:", uid);

            return {
                success: true,
                message: "Account fi ragaan isaa haqameera."
            };
        } catch (error) {
            console.error(
                "[ORO-DELETE] Failed:",
                uid,
                error
            );

            throw new HttpsError(
                "internal",
                "Account haquun guutuu hin milkoofne. Deeggarsa qunnamaa."
            );
        }
    }
);

/* =====================================================
   4. NOTIFICATION HELPERS
===================================================== */

function getNotificationTitle(type) {
    const titles = {
        like: "ORO-CONNECT ❤️",
        comment: "ORO-CONNECT 💬",
        reply: "ORO-CONNECT 💬",
        follow: "ORO-CONNECT 👤",
        message: "ORO-CONNECT ✉️",
        call: "ORO-CONNECT 📞",
        incoming_call: "ORO-CONNECT 📞",
        general: "ORO-CONNECT"
    };

    return titles[String(type || "general").toLowerCase()]
        || titles.general;
}

function getNotificationBody(data) {
    return String(
        data.text ||
        data.body ||
        "Beeksisa haaraa qabda."
    ).slice(0, 250);
}

function getSafeNotificationUrl(value) {
    if (typeof value !== "string") return "/";

    const url = value.trim();

    if (
        !url ||
        url.length > 500 ||
        !url.startsWith("/") ||
        url.startsWith("//") ||
        url.includes("\\")
    ) {
        return "/";
    }

    return url;
}

function getNotificationCategory(type) {
    const value = String(type || "general").toLowerCase();

    if (
        [
            "like",
            "reaction_like",
            "reaction_heart",
            "reaction_love",
            "reaction_haha",
            "reaction_wow",
            "reaction_sad",
            "reaction_angry",
            "reaction_care"
        ].includes(value)
    ) return "likes";

    if (["comment", "reply"].includes(value)) {
        return "comments";
    }

    if (
        ["message", "new_voice_message"].includes(value)
    ) return "messages";

    if (
        ["call", "incoming_call"].includes(value)
    ) return "calls";

    if (
        ["mention", "follow"].includes(value)
    ) return "mentions";

    if (value === "share") return "shares";

    if (value === "general") return null;

    return false;
}

async function getUserNotificationSettings(uid) {
    const snapshot = await db
        .collection("users")
        .doc(uid)
        .collection("settings")
        .doc("notifications")
        .get();

    return {
        likes: true,
        comments: true,
        messages: true,
        calls: true,
        mentions: true,
        shares: true,
        push: true,
        sound: true,
        dnd: false,
        dndStart: "22:00",
        dndEnd: "07:00",
        timezone: "Africa/Addis_Ababa",
        ...(snapshot.exists ? snapshot.data() : {})
    };
}

function isValidTime(value) {
    return (
        typeof value === "string" &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
    );
}

function isDoNotDisturbActive(settings) {
    if (settings.dnd !== true) return false;

    const start = settings.dndStart;
    const end = settings.dndEnd;

    if (!isValidTime(start) || !isValidTime(end)) {
        return false;
    }

    if (start === end) return false;

    let timezone = settings.timezone;

    if (
        typeof timezone !== "string" ||
        timezone.length > 100
    ) {
        timezone = "Africa/Addis_Ababa";
    }

    try {
        const parts = new Intl.DateTimeFormat("en-GB", {
            timeZone: timezone,
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
        }).formatToParts(new Date());

        const hour = Number(
            parts.find(part => part.type === "hour").value
        );

        const minute = Number(
            parts.find(part => part.type === "minute").value
        );

        const current = hour * 60 + minute;
        const startMinutes =
            Number(start.slice(0, 2)) * 60 +
            Number(start.slice(3, 5));

        const endMinutes =
            Number(end.slice(0, 2)) * 60 +
            Number(end.slice(3, 5));

        if (startMinutes < endMinutes) {
            return (
                current >= startMinutes &&
                current < endMinutes
            );
        }

        return (
            current >= startMinutes ||
            current < endMinutes
        );
    } catch (error) {
        console.warn("[ORO-DND] Invalid timezone:", error);
        return false;
    }
}

async function isNotificationAllowed(uid, type) {
    const settings = await getUserNotificationSettings(uid);

    if (settings.push === false) return false;

    const category = getNotificationCategory(type);

    if (category === false) return false;

    if (category && settings[category] === false) {
        return false;
    }

    if (isDoNotDisturbActive(settings)) {
        return false;
    }

    return settings;
}

/* =====================================================
   5. FCM DEVICE TOKEN HELPERS
===================================================== */

async function getActiveDeviceTokens(uid) {
    const snapshot = await db
        .collection("users")
        .doc(uid)
        .collection("private")
        .doc("fcm")
        .collection("tokens")
        .where("active", "==", true)
        .get();

    return snapshot.docs
        .map(document => ({
            ref: document.ref,
            token: document.get("fcmToken")
        }))
        .filter(item =>
            typeof item.token === "string" &&
            item.token.length >= 20
        );
}

async function deactivateInvalidTokens(items, responses) {
    const batch = db.batch();
    let count = 0;

    responses.forEach((result, index) => {
        if (
            result.success ||
            !INVALID_FCM_ERRORS.includes(result.error?.code)
        ) {
            return;
        }

        batch.set(
            items[index].ref,
            {
                active: false,
                fcmToken:
                    admin.firestore.FieldValue.delete(),
                lastTokenUpdate:
                    admin.firestore.FieldValue.serverTimestamp()
            },
            { merge: true }
        );

        count++;
    });

    if (count > 0) {
        await batch.commit();
    }

    return count;
}

async function sendToUserDevices(uid, message) {
    const devices = await getActiveDeviceTokens(uid);

    if (devices.length === 0) {
        console.info("[ORO-FCM] No active device tokens:", uid);
        return { successCount: 0, failureCount: 0 };
    }

    let successCount = 0;
    let failureCount = 0;

    for (let i = 0; i < devices.length; i += 500) {
        const chunk = devices.slice(i, i + 500);

        const response = await admin.messaging()
            .sendEachForMulticast({
                ...message,
                tokens: chunk.map(item => item.token)
            });

        successCount += response.successCount;
        failureCount += response.failureCount;

        await deactivateInvalidTokens(
            chunk,
            response.responses
        );
    }

    return { successCount, failureCount };
}

/* =====================================================
   6. SEND PUSH NOTIFICATION
===================================================== */

async function sendORONotification(notificationId, data) {
    const recipientUid =
        data.toUserId ||
        data.userId ||
        data.recipientId ||
        data.receiverId ||
        data.toUid;

    if (
        typeof recipientUid !== "string" ||
        !recipientUid.trim()
    ) {
        console.warn(
            "[ORO-FCM] Recipient UID hin jiru:",
            notificationId
        );
        return;
    }

    const senderId =
        data.fromUserId ||
        data.senderId ||
        data.fromUid;

    if (senderId && senderId === recipientUid) return;

    const type = String(data.type || "general");

    const settings = await isNotificationAllowed(
        recipientUid,
        type
    );

    if (!settings) {
        console.info(
            "[ORO-FCM] Notification blocked by settings:",
            notificationId
        );
        return;
    }

    const title = getNotificationTitle(type);
    const body = getNotificationBody(data);
    const url = getSafeNotificationUrl(
        data.url || data.link
    );

    const message = {
        notification: {
            title,
            body
        },

        data: {
            title,
            body,
            type,
            notificationId: String(notificationId),
            url,
            senderId: String(senderId || ""),
            recipientUid: String(recipientUid),
            sound: settings.sound === false ? "false" : "true"
        },

        android: {
            priority: "high",
            notification: {
                channelId: "oro_notifications",
                ...(settings.sound !== false
                    ? { sound: "default" }
                    : {}),
                defaultVibrateTimings: true
            }
        },

        webpush: {
            headers: {
                Urgency: "high",
                TTL: "86400"
            },
            notification: {
                title,
                body,
                icon: "/icon(1).png",
                badge: "/icon(1).png",
                tag: String(notificationId),
                renotify: true
            },
            fcmOptions: {
                link:
                    "https://oro-connect-1f468.web.app" + url
            }
        }
    };

    const result = await sendToUserDevices(
        recipientUid,
        message
    );

    console.log("[ORO-FCM] Notification delivery:", {
        notificationId,
        recipientUid,
        ...result
    });

    return result;
}

/* =====================================================
   7. FIRESTORE NOTIFICATION TRIGGER
===================================================== */

exports.sendORONotification = onDocumentCreated(
    {
        document: "notifications/{notificationId}",
        region: REGION
    },
    async (event) => {
        const snapshot = event.data;

        if (!snapshot) return;

        const data = snapshot.data();

        if (!data) return;

        try {
            await sendORONotification(
                event.params.notificationId,
                data
            );
        } catch (error) {
            console.error(
                "[ORO-FCM] Trigger failed:",
                event.params.notificationId,
                error
            );

            throw error;
        }
    }
);

/* =====================================================
   8. INCOMING CALL FCM PUSH
===================================================== */

exports.sendIncomingCallNotification = onDocumentCreated(
    {
        document: "calls/{roomID}",
        region: REGION,
        memory: "256MiB",
        timeoutSeconds: 60
    },
    async (event) => {
        const snapshot = event.data;

        if (!snapshot) return;

        const call = snapshot.data();
        const roomID = event.params.roomID;

        if (
            !call ||
            call.status !== "calling" ||
            !roomID ||
            typeof call.callerID !== "string" ||
            typeof call.receiverID !== "string" ||
            call.callerID === call.receiverID ||
            !["voice", "video"].includes(call.type)
        ) {
            console.warn(
                "[ORO-CALL] Invalid call document:",
                roomID
            );
            return;
        }

        if (
            !Array.isArray(call.participantIDs) ||
            !call.participantIDs.includes(call.callerID) ||
            !call.participantIDs.includes(call.receiverID)
        ) {
            console.warn(
                "[ORO-CALL] Invalid participants:",
                roomID
            );
            return;
        }

        const receiverUID = call.receiverID;

        const settings = await isNotificationAllowed(
            receiverUID,
            "incoming_call"
        );

        if (!settings) {
            console.info(
                "[ORO-CALL] Call notification blocked:",
                roomID
            );
            return;
        }

        const isVideo = call.type === "video";

        const title = isVideo
            ? "ORO-CONNECT 📹"
            : "ORO-CONNECT 📞";

        const body = isVideo
            ? "Bilbila viidiyoo siif bilbileera."
            : "Bilbila sagalee siif bilbileera.";

        const message = {
            data: {
                title,
                body,
                type: "incoming_call",
                roomID: String(roomID),
                callType: isVideo ? "video" : "voice",
                link: `call:${roomID}`,
                senderId: String(call.callerID),
                recipientUid: String(receiverUID),
                sound: settings.sound === false ? "false" : "true"
            },

            android: {
                priority: "high",
                ttl: 60000
            },

            webpush: {
                headers: {
                    Urgency: "high",
                    TTL: "60"
                }
            }
        };

        const result = await sendToUserDevices(
            receiverUID,
            message
        );

        console.log("[ORO-CALL] Incoming call delivery:", {
            roomID,
            receiverUID,
            ...result
        });
    }
);

/* =====================================================
   9. AUTO DELETE EXPIRED CHAT MESSAGES
===================================================== */

exports.autoDeleteExpiredMessages = onSchedule(
    {
        schedule: "every 15 minutes",
        timeZone: "Africa/Addis_Ababa",
        region: REGION,
        timeoutSeconds: 120,
        memory: "256MiB"
    },
    async () => {
        const now = admin.firestore.Timestamp.now();

        const snapshot = await db
            .collectionGroup("messages")
            .where("autoDeleteScope", "==", "chat-message")
            .where("expiresAt", "<=", now)
            .orderBy("expiresAt", "asc")
            .limit(400)
            .get();

        if (snapshot.empty) {
            console.log("[ORO-AUTO-DELETE] No expired messages.");
            return;
        }

        const batch = db.batch();

        for (const document of snapshot.docs) {
            batch.delete(document.ref);
        }

        await batch.commit();

        console.log(
            "[ORO-AUTO-DELETE] Expired messages deleted:",
            snapshot.size
        );
    }
);

/* =====================================================
   10. INITIALIZATION
===================================================== */

console.log(
    "[ORO-CONNECT] Cloud Functions initialized."
);
