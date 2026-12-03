
const {
    onCall,
    HttpsError
} = require("firebase-functions/v2/https");

const {
    onDocumentCreated,
    onDocumentWritten
} = require("firebase-functions/v2/firestore");

const {
    onSchedule
} = require("firebase-functions/v2/scheduler");

const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();
const bucket = admin.storage().bucket();
const rtdb = admin.database();

const REGION = "us-central1";
const DELETE_TIMEOUT = 540;

const INVALID_FCM_ERRORS = [
    "messaging/invalid-registration-token",
    "messaging/registration-token-not-registered"
];
/* =====================================================
   1. SUPABASE + FIREBASE AUTH ROLE
===================================================== */

exports.ensureSupabaseRole = onCall(
    {
        region: REGION,
        enforceAppCheck: true
    },
    async (request) => {
        if (!request.auth) {
            throw new HttpsError(
                "unauthenticated",
                "Dura account keessan seenaa."
            );
        }
        
        const uid = request.auth.uid;
        let stage = "getUser";
        
        try {
            const userRecord = await admin.auth().getUser(uid);
            
            const existingClaims =
                userRecord.customClaims || {};
            
            if (existingClaims.role !== "authenticated") {
                stage = "setCustomUserClaims";
                
                await admin.auth().setCustomUserClaims(uid, {
                    ...existingClaims,
                    role: "authenticated"
                });
            }
            
            console.log("[ORO-SUPABASE] Role assigned:", {
                uid,
                stage,
                role: "authenticated"
            });
            
            return {
                success: true,
                uid,
                role: "authenticated"
            };
            
        } catch (error) {
            console.error("[ORO-SUPABASE] ROLE ERROR:", {
                uid,
                stage,
                code: error.code || null,
                message: error.message || String(error),
                stack: error.stack || null
            });
            
            throw new HttpsError(
                "internal",
                "Supabase role assignment failed."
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
        const snapshot =
            await queryRef.limit(200).get();

        if (snapshot.empty) break;

        for (const document of snapshot.docs) {
            await db.recursiveDelete(document.ref);
            deleted++;
        }
    }

    return deleted;
}


async function deleteStoragePrefix(prefix) {
    const [files] = await bucket.getFiles({
        prefix
    });

    for (const file of files) {
        try {
            await file.delete();

        } catch (error) {
            if (Number(error.code) !== 404) {
                throw error;
            }
        }
    }
}


/* =====================================================
   3. DELETE MY ACCOUNT
===================================================== */

exports.deleteMyAccount = onCall(
    {
        region: REGION,
        enforceAppCheck: true,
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

        // Recent login mirkaneessi.
        const authTime = Number(
            request.auth.token.auth_time || 0
        );

        const now = Math.floor(Date.now() / 1000);

        if (
            !authTime ||
            now - authTime > 5 * 60
        ) {
            throw new HttpsError(
                "failed-precondition",
                "Nageenyaaf irra deebi'anii seenuun barbaachisa."
            );
        }

        const userRef =
            db.collection("users").doc(uid);

        try {
            // Posts.
            await deleteQuery(
                db.collection("posts")
                    .where("userId", "==", uid)
            );

            // Stories.
            await deleteQuery(
                db.collection("stories")
                    .where("userId", "==", uid)
            );

            // Videos.
            await deleteQuery(
                db.collection("videos")
                    .where("userId", "==", uid)
            );

            // Calls as caller.
            await deleteQuery(
                db.collection("calls")
                    .where("callerID", "==", uid)
            );

            // Calls as receiver.
            await deleteQuery(
                db.collection("calls")
                    .where("receiverID", "==", uid)
            );

            // Call history.
            await deleteQuery(
                db.collection("callLogs")
                    .where(
                        "participantIDs",
                        "array-contains",
                        uid
                    )
            );

            // Notifications sent.
            await deleteQuery(
                db.collection("notifications")
                    .where("fromUserId", "==", uid)
            );

            // Notifications received.
            await deleteQuery(
                db.collection("notifications")
                    .where("toUserId", "==", uid)
            );

            // Storage.
            await deleteStoragePrefix(
                `users/${uid}/`
            );

            await deleteStoragePrefix(
                `profiles/${uid}/`
            );

            // Realtime Database presence.
            await rtdb.ref(`status/${uid}`).remove();

            // User document and subcollections.
            await db.recursiveDelete(userRef);

            // Firebase Authentication.
            await admin.auth().deleteUser(uid);

            console.log(
                "[ORO-DELETE] Account deleted:",
                uid
            );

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

async function claimNotificationDelivery(notificationId) {
    const ref = db.collection("notificationDelivery")
        .doc(String(notificationId));

    return db.runTransaction(async transaction => {
        const snapshot = await transaction.get(ref);
        const now = Date.now();

        if (snapshot.exists) {
            const data = snapshot.data();

            if (data.status === "sent") {
                return false;
            }

            if (
                data.status === "sending" &&
                now - Number(data.startedAt || 0) < 120000
            ) {
                return false;
            }
        }

        transaction.set(ref, {
            status: "sending",
            startedAt: now,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        return true;
    });
}

async function completeNotificationDelivery(notificationId) {
    await db.collection("notificationDelivery")
        .doc(String(notificationId))
        .set({
            status: "sent",
            sentAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
}

async function failNotificationDelivery(notificationId, error) {
    await db.collection("notificationDelivery")
        .doc(String(notificationId))
        .set({
            status: "failed",
            error: String(error?.message || "Unknown error").slice(0, 300),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
}
/* =====================================================
   4. NOTIFICATION HELPERS
===================================================== */

function getNotificationTitle(type) {
    const titles = {
        like: "ORO-CONNECT ❤️",
        reaction: "ORO-CONNECT ❤️",
        comment: "ORO-CONNECT 💬",
        reply: "ORO-CONNECT 💬",
        follow: "ORO-CONNECT 👤",
        message: "ORO-CONNECT ✉️",
        new_voice_message: "ORO-CONNECT 🎤",
        call: "ORO-CONNECT 📞",
        incoming_call: "ORO-CONNECT 📞",
        mention: "ORO-CONNECT @",
        share: "ORO-CONNECT 🔗",
        general: "ORO-CONNECT"
    };

    const normalized = String(
        type || "general"
    ).toLowerCase().trim();

    return (
        titles[normalized] ||
        (
            normalized.startsWith("reaction_")
                ? titles.reaction
                : titles.general
        )
    );
}


function getNotificationBody(data) {
    const text = String(
        data.text ||
        data.body ||
        "Beeksisa haaraa qabda."
    );

    return text.slice(0, 250);
}


/* =====================================================
   5. SAFE NOTIFICATION URL
===================================================== */

function getSafeNotificationUrl(value) {
    const fallback = "/";

    if (
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 500
    ) {
        return fallback;
    }

    const url = value.trim();

    if (
        !url.startsWith("/") ||
        url.startsWith("//") ||
        url.includes("\\") ||
        /[\u0000-\u001F\u007F]/.test(url)
    ) {
        return fallback;
    }

    try {
        const parsed = new URL(
            url,
            "https://oro-connect-1f468.web.app"
        );

        if (
            parsed.origin !==
            "https://oro-connect-1f468.web.app"
        ) {
            return fallback;
        }

        return (
            parsed.pathname +
            parsed.search +
            parsed.hash
        );

    } catch {
        return fallback;
    }
}


/* =====================================================
   6. NOTIFICATION SETTINGS + DO NOT DISTURB
===================================================== */

function isValidTime(value) {
    return (
        typeof value === "string" &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
    );
}


function getMinutesFromTime(value) {
    const [hours, minutes] = value
        .split(":")
        .map(Number);

    return hours * 60 + minutes;
}


function isDNDActive(settings) {
    if (settings.dnd !== true) {
        return false;
    }

    const start = settings.dndStart || "22:00";
    const end = settings.dndEnd || "07:00";

    if (
        !isValidTime(start) ||
        !isValidTime(end) ||
        start === end
    ) {
        return false;
    }

    let timezone = settings.timezone;

    if (
        typeof timezone !== "string" ||
        timezone.length > 100
    ) {
        timezone = "Africa/Addis_Ababa";
    }

    let currentTime;

    try {
        const parts = new Intl.DateTimeFormat(
            "en-GB",
            {
                timeZone: timezone,
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23"
            }
        ).formatToParts(new Date());

        const hour = Number(
            parts.find(p => p.type === "hour")?.value
        );

        const minute = Number(
            parts.find(p => p.type === "minute")?.value
        );

        currentTime = hour * 60 + minute;

    } catch {
        // Timezone dogoggora yoo ta'e,
        // Addis Ababa fayyadami.
        const parts = new Intl.DateTimeFormat(
            "en-GB",
            {
                timeZone: "Africa/Addis_Ababa",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23"
            }
        ).formatToParts(new Date());

        const hour = Number(
            parts.find(p => p.type === "hour")?.value
        );

        const minute = Number(
            parts.find(p => p.type === "minute")?.value
        );

        currentTime = hour * 60 + minute;
    }

    const startMinutes =
        getMinutesFromTime(start);

    const endMinutes =
        getMinutesFromTime(end);

    // DND halkan hin dabarre.
    if (startMinutes < endMinutes) {
        return (
            currentTime >= startMinutes &&
            currentTime < endMinutes
        );
    }

    // DND midnight darbuu.
    return (
        currentTime >= startMinutes ||
        currentTime < endMinutes
    );
}


function getNotificationSettingKey(type) {
    const normalized = String(
        type || "general"
    ).toLowerCase().trim();

    if (
        normalized === "like" ||
        normalized === "reaction" ||
        normalized.startsWith("reaction_")
    ) {
        return "likes";
    }

    if (
        normalized === "comment" ||
        normalized === "reply"
    ) {
        return "comments";
    }

    if (
        normalized === "message" ||
        normalized === "new_voice_message"
    ) {
        return "messages";
    }

    if (
        normalized === "call" ||
        normalized === "incoming_call"
    ) {
        return "calls";
    }

    if (
        normalized === "mention" ||
        normalized === "follow"
    ) {
        return "mentions";
    }

    if (normalized === "share") {
        return "shares";
    }

    return null;
}


async function isNotificationAllowedForUser(
    uid,
    type
) {
    const settingsRef = db
        .collection("users")
        .doc(uid)
        .collection("settings")
        .doc("notifications");

    const snapshot = await settingsRef.get();

    // Settings hin jirre yoo ta'e defaults fayyadami.
    const settings = snapshot.exists
        ? snapshot.data()
        : {};

    if (settings.push === false) {
        return false;
    }

    const settingKey =
        getNotificationSettingKey(type);

    if (
        settingKey &&
        settings[settingKey] === false
    ) {
        return false;
    }

    if (isDNDActive(settings)) {
        return false;
    }

    return true;
}


/* =====================================================
   7. FCM MULTI-DEVICE TOKEN HELPER
===================================================== */

async function getUserFCMTokens(uid) {
    const tokensRef = db
        .collection("users")
        .doc(uid)
        .collection("private")
        .doc("fcm")
        .collection("tokens");

    const snapshot = await tokensRef
        .where("active", "==", true)
        .get();

    const tokens = [];

    for (const doc of snapshot.docs) {
        const token = doc.get("fcmToken");

        if (
            typeof token === "string" &&
            token.length >= 20
        ) {
            tokens.push({
                token,
                ref: doc.ref
            });
        }
    }

    return tokens;
}


/* =====================================================
   8. SEND TO ALL USER DEVICES
===================================================== */

async function sendToUserDevices(
    uid,
    message,
    logPrefix
) {
    const devices =
        await getUserFCMTokens(uid);

    if (!devices.length) {
        console.info(
            `${logPrefix} Active FCM token hin jiru:`,
            uid
        );

        return {
            successCount: 0,
            failureCount: 0
        };
    }

    let successCount = 0;
    let failureCount = 0;

    // FCM multicast batch max 500.
    for (
        let i = 0;
        i < devices.length;
        i += 500
    ) {
        const batch = devices.slice(i, i + 500);

        const response = await admin.messaging()
            .sendEachForMulticast({
                ...message,
                tokens: batch.map(
                    device => device.token
                )
            });

        successCount += response.successCount;
        failureCount += response.failureCount;

        const cleanupTasks = [];

        response.responses.forEach(
            (result, index) => {
                if (result.success) return;

                const code = result.error?.code;

                console.warn(
                    `${logPrefix} Device send failed:`,
                    code
                );

                if (
                    INVALID_FCM_ERRORS.includes(code)
                ) {
                    cleanupTasks.push(
                        batch[index].ref.update({
                            active: false,

                            fcmToken:
                                admin.firestore.FieldValue.delete(),

                            lastTokenUpdate:
                                admin.firestore.FieldValue.serverTimestamp()
                        })
                    );
                }
            }
        );

        await Promise.allSettled(cleanupTasks);
    }

    console.log(
        `${logPrefix} Multidevice result:`,
        {
            uid,
            successCount,
            failureCount
        }
    );

    return {
        successCount,
        failureCount
    };
}


/* =====================================================
   9. SEND NORMAL PUSH NOTIFICATION
===================================================== */

async function sendORONotification(
    notificationId,
    data
) {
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
        data.fromUid ||
        "";

    if (
        senderId &&
        senderId === recipientUid
    ) {
        return;
    }

    const type = String(
        data.type || "general"
    ).toLowerCase().trim();

    // User notification settings server-side mirkaneessi.
    const allowed =
        await isNotificationAllowedForUser(
            recipientUid,
            type
        );

    if (!allowed) {
        console.info(
            "[ORO-FCM] Blocked by notification settings:",
            {
                notificationId,
                recipientUid,
                type
            }
        );

        return;
    }

    const title =
        getNotificationTitle(type);

    const body =
        getNotificationBody(data);

    const url =
        getSafeNotificationUrl(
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
            link: url,
            senderId: String(senderId),
            recipientUid: String(recipientUid)
        },

        android: {
            priority: "high",

            notification: {
                channelId: "oro_notifications",
                sound: "default",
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
                    "https://oro-connect-1f468.web.app" +
                    url
            }
        }
    };

    return await sendToUserDevices(
        recipientUid,
        message,
        "[ORO-FCM]"
    );
}


/* =====================================================
   10. FIRESTORE NOTIFICATION TRIGGER
===================================================== */

exports.sendORONotification = onDocumentCreated(
    {
        document: "notifications/{notificationId}",
        region: REGION,
        retry: true
    },
    
    async (event) => {
        const snapshot = event.data;
        if (!snapshot) return;
        
        const notificationId =
            event.params.notificationId;
        
        const data = snapshot.data();
        if (!data) return;
        
        const claimed =
            await claimNotificationDelivery(notificationId);
        
        if (!claimed) {
            console.log(
                "[ORO-FCM] Already processing or sent:",
                notificationId
            );
            return;
        }
        
        try {
            await sendORONotification(
                notificationId,
                data
            );
            
            await completeNotificationDelivery(
                notificationId
            );
            
        } catch (error) {
            await failNotificationDelivery(
                notificationId,
                error
            );
            
            console.error(
                "[ORO-FCM] Trigger failed:",
                notificationId,
                error
            );
            
            throw error;
        }
    }
);
/* =====================================================
   11. INCOMING CALL PUSH NOTIFICATION
===================================================== */

exports.sendIncomingCallNotification =
    onDocumentCreated(
        {
            document: "calls/{roomID}",
            region: REGION,
            memory: "256MiB",
            timeoutSeconds: 60,
            retry: true
        },

        async (event) => {
            const snapshot = event.data;
            if (!snapshot) return;

            const call = snapshot.data();
            const roomID = event.params.roomID;

            // Call document mirkaneessi.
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

            // Participants mirkaneessi.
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

            // Calls notification setting fi DND.
            const allowed =
                await isNotificationAllowedForUser(
                    receiverUID,
                    "incoming_call"
                );

            if (!allowed) {
                console.info(
                    "[ORO-CALL] Blocked by settings:",
                    { roomID, receiverUID }
                );
                return;
            }

            // Duplicate notification ittisi.
            const deliveryID = `incoming-call-${roomID}`;

            const claimed =
                await claimNotificationDelivery(deliveryID);

            if (!claimed) {
                console.info(
                    "[ORO-CALL] Already processing or sent:",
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

            // Data-only push.
            const message = {
                data: {
                    title,
                    body,
                    type: "incoming_call",
                    roomID: String(roomID),
                    callType: isVideo ? "video" : "voice",
                    link: `call:${roomID}`,
                    url: `call:${roomID}`,
                    senderId: String(call.callerID),
                    recipientUid: String(receiverUID)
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

            try {
                await sendToUserDevices(
                    receiverUID,
                    message,
                    "[ORO-CALL]"
                );

                await completeNotificationDelivery(
                    deliveryID
                );

                console.log(
                    "[ORO-CALL] Incoming call push processed:",
                    { roomID, receiverUID }
                );

            } catch (error) {
                await failNotificationDelivery(
                    deliveryID,
                    error
                );

                console.error(
                    "[ORO-CALL] FCM failed:",
                    {
                        roomID,
                        receiverUID,
                        code: error.code,
                        message: error.message
                    }
                );

                throw error;
            }
        }
    );
/* =====================================================
   12. ORO-CONNECT AUTOMATIC MESSAGE DELETION
===================================================== */

exports.autoDeleteExpiredMessages = onSchedule(
    {
        schedule: "every 15 minutes",
        timeZone: "Africa/Addis_Ababa",
        region: REGION,
        memory: "256MiB",
        timeoutSeconds: 120,
        maxInstances: 1
    },
    
    async () => {
        const now = admin.firestore.Timestamp.now();
        
        let totalDeleted = 0;
        let batchesProcessed = 0;
        
        try {
            while (batchesProcessed < 5) {
                const snapshot = await db
                    .collectionGroup("messages")
    .where("autoDeleteScope", "==", "chat-message")
    .where("expiresAt", "<=", now)
    .orderBy("expiresAt", "asc")
    .limit(400)
                    .get();
                
                if (snapshot.empty) break;
                
                const batch = db.batch();
                
                snapshot.docs.forEach((messageDoc) => {
                    batch.delete(messageDoc.ref);
                });
                
                await batch.commit();
                
                totalDeleted += snapshot.size;
                batchesProcessed++;
                
                if (snapshot.size < 400) break;
            }
            
            console.log(
                "[ORO-AUTO-DELETE] Completed:",
                {
                    totalDeleted,
                    batchesProcessed,
                    checkedAt: now.toDate().toISOString()
                }
            );
            
        } catch (error) {
            console.error(
                "[ORO-AUTO-DELETE] Failed:",
                error
            );
            
            throw error;
        }
    }
);
/* =====================================================
   13. ORO-CONNECT BUSINESS ACCOUNT ADMIN APPROVAL
===================================================== */

exports.reviewOROBusinessApplication = onCall(
    {
        region: REGION,
        enforceAppCheck: true
    },

    async (request) => {
        // 1. Admin authentication
        if (!request.auth) {
            throw new HttpsError(
                "unauthenticated",
                "Dura account keessan seenaa."
            );
        }

        // Custom claim admin mirkaneessi.
        if (request.auth.token.admin !== true) {
            throw new HttpsError(
                "permission-denied",
                "Hojii kana Admin qofatu raawwachuu danda'a."
            );
        }

        const reviewerUid = request.auth.uid;

        const uid = request.data?.uid;
        const decision = request.data?.decision;
        const reason = request.data?.reason;

        // 2. Input validation
        if (
            typeof uid !== "string" ||
            uid.trim().length < 1 ||
            uid.length > 128
        ) {
            throw new HttpsError(
                "invalid-argument",
                "User UID sirrii galchi."
            );
        }

        if (!["approve", "reject"].includes(decision)) {
            throw new HttpsError(
                "invalid-argument",
                "Murtiin approve ykn reject ta'uu qaba."
            );
        }

        if (
            reason !== undefined &&
            (
                typeof reason !== "string" ||
                reason.length > 500
            )
        ) {
            throw new HttpsError(
                "invalid-argument",
                "Sababni murtii hanga arfii 500 qofa ta'uu qaba."
            );
        }

        const cleanReason =
            typeof reason === "string"
                ? reason.trim()
                : "";

        const applicationRef = db
            .collection("businessApplications")
            .doc(uid);

        const userRef = db
            .collection("users")
            .doc(uid);

        try {
            const result = await db.runTransaction(
                async (transaction) => {
                    // 3. Application fi user documents dubbisi.
                    const applicationSnapshot =
                        await transaction.get(applicationRef);

                    const userSnapshot =
                        await transaction.get(userRef);

                    if (!applicationSnapshot.exists) {
                        throw new HttpsError(
                            "not-found",
                            "Business application hin argamne."
                        );
                    }

                    if (!userSnapshot.exists) {
                        throw new HttpsError(
                            "not-found",
                            "User profile hin argamne."
                        );
                    }

                    const application =
                        applicationSnapshot.data();

                    if (application.ownerUid !== uid) {
                        throw new HttpsError(
                            "permission-denied",
                            "Application abbaa isaa waliin wal hin simu."
                        );
                    }

                    // 4. Pending application qofa fudhadhu.
                    if (application.status !== "pending") {
                        throw new HttpsError(
                            "failed-precondition",
                            "Application kun duraan ilaalameera."
                        );
                    }

                    const now =
                        admin.firestore.FieldValue.serverTimestamp();

                    // 5. APPROVE
                    if (decision === "approve") {
                        transaction.update(
                            applicationRef,
                            {
                                status: "approved",
                                reviewedBy: reviewerUid,
                                reviewedAt: now,
                                updatedAt: now,
                                rejectionReason:
                                    admin.firestore.FieldValue.delete()
                            }
                        );

                        // Admin SDK qofa businessAccount mirkaneessa.
                        transaction.update(
                            userRef,
                            {
                                businessAccount: {
                                    status: "approved",
                                    verified: true,
                                    applicationId: uid,
                                    businessName:
                                        application.businessName,
                                    category:
                                        application.category,
                                    website:
                                        application.website || "",
                                    description:
                                        application.description || "",
                                    verifiedAt: now,
                                    verifiedBy: reviewerUid
                                }
                            }
                        );

                        return {
                            success: true,
                            status: "approved",
                            uid
                        };
                    }

                    // 6. REJECT
                    transaction.update(
                        applicationRef,
                        {
                            status: "rejected",
                            reviewedBy: reviewerUid,
                            reviewedAt: now,
                            updatedAt: now,
                            rejectionReason:
                                cleanReason || "Application hin mirkanoofne."
                        }
                    );

                    return {
                        success: true,
                        status: "rejected",
                        uid
                    };
                }
            );

            console.log(
                "[ORO-BUSINESS] Application reviewed:",
                {
                    uid,
                    decision,
                    reviewerUid
                }
            );

            return result;

        } catch (error) {
            console.error(
                "[ORO-BUSINESS] Review failed:",
                {
                    uid,
                    reviewerUid,
                    error: error.message
                }
            );

            if (error instanceof HttpsError) {
                throw error;
            }

            throw new HttpsError(
                "internal",
                "Business application ilaaluu hin dandeenye."
            );
        }
    }
);
/* =========================================================
   ORO-CONNECT APP-WIDE SEARCH ENGINE
   USERS + POSTS + VIDEOS + STORIES
   PRODUCTION SEARCH INDEX
========================================================= */

const ORO_SEARCH_COLLECTION = "oroSearchIndex";

const ORO_SEARCH_LIMIT = 60;
const ORO_SEARCH_CANDIDATE_LIMIT = 300;
const ORO_SEARCH_MIN_LENGTH = 2;
const ORO_SEARCH_MAX_LENGTH = 100;
const ORO_SEARCH_BATCH_SIZE = 400;


/* =====================================================
   1. NORMALIZE SEARCH TEXT
===================================================== */

function oroNormalizeSearchText(value) {
    return String(value || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}


/* =====================================================
   2. CREATE PREFIX SEARCH TOKENS
===================================================== */

function oroCreateSearchTokens(value) {
    const normalized =
        oroNormalizeSearchText(value);

    const words = normalized
        .split(/\s+/)
        .filter(word => word.length >= 2);

    const tokens = new Set();

    for (const word of words) {
        const max = Math.min(word.length, 24);

        for (let i = 2; i <= max; i++) {
            tokens.add(word.slice(0, i));
        }
    }

    return {
        normalized,
        words,
        tokens: [...tokens].slice(0, 400)
    };
}


/* =====================================================
   3. SAFE STRING HELPER
===================================================== */

function oroSafeString(value, maxLength = 500) {
    if (typeof value !== "string") return "";

    return value
        .trim()
        .slice(0, maxLength);
}


/* =====================================================
   4. PRIVACY CHECK
===================================================== */

function oroIsPrivate(data = {}) {
    const privateValues = [
        "private",
        "only_me",
        "only-me",
        "friends",
        "followers"
    ];

    const privacy = String(
        data.privacy || ""
    ).toLowerCase().trim();

    const profileVisibility = String(
        data.profileVisibility || ""
    ).toLowerCase().trim();

    const accountPrivacy = String(
        data.accountPrivacy || ""
    ).toLowerCase().trim();

    return (
        data.isPrivate === true ||
        data.private === true ||
        privateValues.includes(privacy) ||
        privateValues.includes(profileVisibility) ||
        privateValues.includes(accountPrivacy)
    );
}


/* =====================================================
   5. STORY EXPIRATION CHECK
===================================================== */

function oroIsStoryExpired(data = {}) {
    const expiresAt = data.expiresAt;

    if (!expiresAt) return true;

    let expiryTime = 0;

    if (typeof expiresAt.toMillis === "function") {
        expiryTime = expiresAt.toMillis();
    } else if (expiresAt instanceof Date) {
        expiryTime = expiresAt.getTime();
    } else if (typeof expiresAt === "number") {
        expiryTime = expiresAt;
    }

    return !expiryTime || expiryTime <= Date.now();
}


/* =====================================================
   6. BUILD SEARCH DOCUMENT
===================================================== */

function oroBuildSearchDocument(
    kind,
    id,
    data = {}
) {
    let ownerUid =
        kind === "user"
            ? id
            : (
                data.userId ||
                data.uid ||
                data.ownerUid ||
                ""
            );

    if (
        typeof ownerUid !== "string" ||
        !ownerUid.trim()
    ) {
        return null;
    }

    if (oroIsPrivate(data)) {
        return null;
    }

    let title = "";
    let snippet = "";
    let mediaUrl = "";
    let searchableText = "";

    /* USER */

    if (kind === "user") {
        title =
            data.userName ||
            data.name ||
            data.displayName ||
            data.username ||
            "ORO User";

        searchableText = [
            data.name,
            data.nameLower,
            data.userName,
            data.userNameLower,
            data.username,
            data.usernameLower,
            data.displayName,
            data.bio,
            data.location,
            data.job,
            data.education,
            data.university,
            data.major
        ]
            .filter(Boolean)
            .join(" ");

        snippet =
            data.bio ||
            data.location ||
            "ORO-CONNECT user";

        mediaUrl =
            data.userPic ||
            data.photoURL ||
            data.profilePic ||
            data.profilePhoto ||
            "";

    }

    /* POST */

    else if (kind === "post") {

        // Public post qofa.
        if (data.privacy !== "public") {
            return null;
        }

        title = "Post";

        searchableText = [
            data.caption,
            data.text,
            data.content,
            data.description
        ]
            .filter(Boolean)
            .join(" ");

        snippet =
            data.caption ||
            data.text ||
            data.content ||
            "";

        mediaUrl =
            data.mediaURL ||
            data.mediaUrl ||
            data.imageURL ||
            data.imageUrl ||
            "";

    }

    /* VIDEO */

    else if (kind === "video") {

        if (
            data.privacy &&
            data.privacy !== "public"
        ) {
            return null;
        }

        title = "Video";

        searchableText = [
            data.caption,
            data.text,
            data.description,
            data.content
        ]
            .filter(Boolean)
            .join(" ");

        snippet =
            data.caption ||
            data.description ||
            data.text ||
            "";

        mediaUrl =
            data.mediaURL ||
            data.mediaUrl ||
            data.videoUrl ||
            data.videoURL ||
            "";

    }

    /* STORY */

    else if (kind === "story") {

        if (oroIsStoryExpired(data)) {
            return null;
        }

        if (
            data.privacy &&
            data.privacy !== "public"
        ) {
            return null;
        }

        title = "Story";

        searchableText = [
            data.caption,
            data.text,
            data.description
        ]
            .filter(Boolean)
            .join(" ");

        snippet =
            data.caption ||
            data.text ||
            "";

        mediaUrl =
            data.mediaURL ||
            data.mediaUrl ||
            "";

    } else {
        return null;
    }

    const tokenData = oroCreateSearchTokens(
        `${title} ${searchableText}`
    );

    if (!tokenData.tokens.length) {
        return null;
    }

    const createdAt =
        data.createdAt &&
        typeof data.createdAt.toMillis === "function"
            ? data.createdAt
            : admin.firestore.Timestamp.now();

    return {
        kind,
        sourceId: id,
        ownerUid,

        title: oroSafeString(title, 150),

        snippet: oroSafeString(
            snippet,
            500
        ),

        mediaUrl: oroSafeString(
            mediaUrl,
            2000
        ),

        normalizedText: tokenData.normalized,

        searchTokens: tokenData.tokens,

        createdAt,

        isSearchable: true,

        indexedAt:
            admin.firestore.FieldValue.serverTimestamp()
    };
}


/* =====================================================
   7. SYNC SEARCH INDEX
===================================================== */

async function oroSyncSearchIndex(
    kind,
    id,
    snapshot
) {
    const indexRef = db
        .collection(ORO_SEARCH_COLLECTION)
        .doc(`${kind}_${id}`);

    if (!snapshot || !snapshot.exists) {
        await indexRef.delete().catch(error => {
            console.warn(
                "[ORO-SEARCH] Index delete warning:",
                error.message
            );
        });

        return;
    }

    const data = snapshot.data() || {};

    const searchDocument =
        oroBuildSearchDocument(
            kind,
            id,
            data
        );

    if (!searchDocument) {
        await indexRef.delete().catch(() => {});
        return;
    }

    await indexRef.set(searchDocument);
}


/* =====================================================
   8. FIRESTORE INDEX TRIGGERS
===================================================== */

exports.indexOROUserForSearch = onDocumentWritten(
    {
        document: "users/{uid}",
        region: REGION,
        retry: true
    },

    async event => {
        await oroSyncSearchIndex(
            "user",
            event.params.uid,
            event.data?.after
        );
    }
);


exports.indexOROPostForSearch = onDocumentWritten(
    {
        document: "posts/{postId}",
        region: REGION,
        retry: true
    },

    async event => {
        await oroSyncSearchIndex(
            "post",
            event.params.postId,
            event.data?.after
        );
    }
);


exports.indexOROVideoForSearch = onDocumentWritten(
    {
        document: "videos/{videoId}",
        region: REGION,
        retry: true
    },

    async event => {
        await oroSyncSearchIndex(
            "video",
            event.params.videoId,
            event.data?.after
        );
    }
);


exports.indexOROStoryForSearch = onDocumentWritten(
    {
        document: "stories/{storyId}",
        region: REGION,
        retry: true
    },

    async event => {
        await oroSyncSearchIndex(
            "story",
            event.params.storyId,
            event.data?.after
        );
    }
);


/* =====================================================
   9. SEARCH SOURCE COLLECTION MAPPER
===================================================== */

function oroGetSourceCollection(kind) {
    const collections = {
        user: "users",
        post: "posts",
        video: "videos",
        story: "stories"
    };

    return collections[kind] || null;
}


/* =====================================================
   10. BLOCK CHECK
===================================================== */

function oroIsBlocked(
    searcherData,
    ownerData,
    ownerUid,
    searcherUid
) {
    const searcherBlocked = [
        ...(Array.isArray(searcherData.blockedUsers)
            ? searcherData.blockedUsers
            : []),

        ...(Array.isArray(searcherData.blockedBy)
            ? searcherData.blockedBy
            : [])
    ];

    const ownerBlocked = [
        ...(Array.isArray(ownerData.blockedUsers)
            ? ownerData.blockedUsers
            : []),

        ...(Array.isArray(ownerData.blockedBy)
            ? ownerData.blockedBy
            : [])
    ];

    return (
        ownerUid === searcherUid ||
        searcherBlocked.includes(ownerUid) ||
        ownerBlocked.includes(searcherUid)
    );
}


/* =====================================================
   11. SEARCH CALLABLE
===================================================== */

exports.searchOROContent = onCall(
    {
        region: REGION,
        timeoutSeconds: 60,
        memory: "512MiB"
    },

    async request => {

        if (!request.auth) {
            throw new HttpsError(
                "unauthenticated",
                "Maaloo jalqaba seeni."
            );
        }

        const rawQuery = request.data?.query;

        if (
            typeof rawQuery !== "string" ||
            rawQuery.length > ORO_SEARCH_MAX_LENGTH
        ) {
            throw new HttpsError(
                "invalid-argument",
                "Search query sirrii miti."
            );
        }

        const normalized =
            oroNormalizeSearchText(rawQuery);

        if (
            normalized.length <
            ORO_SEARCH_MIN_LENGTH
        ) {
            return {
                success: true,
                results: [],
                total: 0
            };
        }

        const queryWords = [
            ...new Set(
                normalized
                    .split(/\s+/)
                    .filter(word => word.length >= 2)
                    .map(word => word.slice(0, 24))
            )
        ].slice(0, 10);

        if (!queryWords.length) {
            return {
                success: true,
                results: [],
                total: 0
            };
        }

        const uid = request.auth.uid;

        try {

            /* SEARCH INDEX */

            const indexSnapshot = await db
                .collection(ORO_SEARCH_COLLECTION)
                .where(
                    "searchTokens",
                    "array-contains-any",
                    queryWords
                )
                .limit(ORO_SEARCH_CANDIDATE_LIMIT)
                .get();

            if (indexSnapshot.empty) {
                return {
                    success: true,
                    results: [],
                    total: 0,
                    indexEmpty: true
                };
            }

            const candidates = indexSnapshot.docs
                .map(document => ({
                    ...document.data(),
                    indexId: document.id
                }))
                .filter(item => {
                    if (
                        item.isSearchable !== true ||
                        !item.sourceId ||
                        !item.ownerUid ||
                        !oroGetSourceCollection(item.kind)
                    ) {
                        return false;
                    }

                    const tokens =
                        Array.isArray(item.searchTokens)
                            ? item.searchTokens
                            : [];

                    return queryWords.every(word =>
                        tokens.includes(word)
                    );
                });

            if (!candidates.length) {
                return {
                    success: true,
                    results: [],
                    total: 0
                };
            }


            /* LOAD SOURCE DOCUMENTS */

            const sourceRefs = candidates.map(item => {
                const collectionName =
                    oroGetSourceCollection(item.kind);

                return db
                    .collection(collectionName)
                    .doc(item.sourceId);
            });

            const ownerIds = [
                ...new Set(
                    candidates.map(item => item.ownerUid)
                )
            ];

            const ownerRefs = ownerIds.map(ownerUid =>
                db.collection("users").doc(ownerUid)
            );

            const allRefs = [
                ...sourceRefs,
                ...ownerRefs
            ];

            const snapshots = [];

            // Batch get: request size to manageable groups.
            for (
                let i = 0;
                i < allRefs.length;
                i += 100
            ) {
                const part = await db.getAll(
                    ...allRefs.slice(i, i + 100)
                );

                snapshots.push(...part);
            }

            const sourceSnapshots =
                snapshots.slice(0, sourceRefs.length);

            const ownerSnapshots =
                snapshots.slice(sourceRefs.length);

            const ownerMap = new Map();

            ownerSnapshots.forEach(snapshot => {
                if (snapshot.exists) {
                    ownerMap.set(
                        snapshot.id,
                        snapshot.data() || {}
                    );
                }
            });


            /* LOAD SEARCHER PROFILE */

            const mySnapshot = await db
                .collection("users")
                .doc(uid)
                .get();

            const myData = mySnapshot.exists
                ? mySnapshot.data() || {}
                : {};


            /* FILTER RESULTS */

            const results = [];

            for (
                let i = 0;
                i < candidates.length;
                i++
            ) {
                const item = candidates[i];
                const source = sourceSnapshots[i];

                if (!source || !source.exists) {
                    continue;
                }

                const data = source.data() || {};

                if (oroIsPrivate(data)) {
                    continue;
                }

                const ownerUid =
                    item.kind === "user"
                        ? source.id
                        : (
                            data.userId ||
                            data.uid ||
                            data.ownerUid ||
                            ""
                        );

                if (!ownerUid) continue;

                const ownerData =
                    ownerMap.get(ownerUid) || {};

                if (
                    oroIsBlocked(
                        myData,
                        ownerData,
                        ownerUid,
                        uid
                    )
                ) {
                    continue;
                }


                /* VERIFY CURRENT VISIBILITY */

                if (
                    item.kind === "post" &&
                    data.privacy !== "public"
                ) {
                    continue;
                }

                if (
                    item.kind === "video" &&
                    data.privacy &&
                    data.privacy !== "public"
                ) {
                    continue;
                }

                if (
                    item.kind === "story" &&
                    (
                        oroIsStoryExpired(data) ||
                        (
                            data.privacy &&
                            data.privacy !== "public"
                        )
                    )
                ) {
                    continue;
                }


                /* REBUILD CURRENT SEARCH TEXT */

                const currentDocument =
                    oroBuildSearchDocument(
                        item.kind,
                        source.id,
                        data
                    );

                if (!currentDocument) {
                    continue;
                }

                const currentWords =
                    currentDocument.normalizedText
                        .split(/\s+/);

                const matchesAllWords =
                    queryWords.every(word =>
                        currentWords.some(token =>
                            token.startsWith(word)
                        )
                    );

                if (!matchesAllWords) {
                    continue;
                }


                /* SAFE RESULT */

                const ownerName =
                    ownerData.userName ||
                    ownerData.name ||
                    ownerData.displayName ||
                    "ORO User";

                const ownerPic =
                    ownerData.userPic ||
                    ownerData.photoURL ||
                    ownerData.profilePic ||
                    "";

                results.push({
                    id: source.id,

                    kind: item.kind,

                    ownerUid,

                    title:
                        item.kind === "user"
                            ? (
                                data.userName ||
                                data.name ||
                                data.displayName ||
                                "ORO User"
                            )
                            : currentDocument.title,

                    ownerName: oroSafeString(
                        ownerName,
                        150
                    ),

                    ownerPic: oroSafeString(
                        ownerPic,
                        2000
                    ),

                    snippet: currentDocument.snippet,

                    mediaUrl: currentDocument.mediaUrl,

                    createdAt:
                        currentDocument.createdAt &&
                        typeof currentDocument.createdAt.toMillis === "function"
                            ? currentDocument.createdAt.toMillis()
                            : 0
                });
            }


            /* RANK RESULTS */

            results.sort((a, b) => {

                const aExact =
                    oroNormalizeSearchText(a.title) === normalized
                        ? 1
                        : 0;

                const bExact =
                    oroNormalizeSearchText(b.title) === normalized
                        ? 1
                        : 0;

                if (aExact !== bExact) {
                    return bExact - aExact;
                }

                const aUser =
                    a.kind === "user" ? 1 : 0;

                const bUser =
                    b.kind === "user" ? 1 : 0;

                if (aUser !== bUser) {
                    return bUser - aUser;
                }

                return b.createdAt - a.createdAt;
            });


            return {
                success: true,

                results: results.slice(
                    0,
                    ORO_SEARCH_LIMIT
                ),

                total: Math.min(
                    results.length,
                    ORO_SEARCH_LIMIT
                )
            };

        } catch (error) {

            console.error(
                "[ORO-SEARCH] Search failed:",
                {
                    uid,
                    query: normalized,
                    code: error.code,
                    message: error.message
                }
            );

            if (error instanceof HttpsError) {
                throw error;
            }

            throw new HttpsError(
                "internal",
                "Barbaacha yeroo ammaa raawwachuun hin danda'amne."
            );
        }
    }
);


/* =====================================================
   12. ADMIN SEARCH INDEX REBUILD
   PAGINATED - LARGE COLLECTION SAFE
===================================================== */

exports.rebuildOROSearchIndex = onCall(
    {
        region: REGION,
        timeoutSeconds: 540,
        memory: "1GiB"
    },

    async request => {

        if (
            !request.auth ||
            request.auth.token.admin !== true
        ) {
            throw new HttpsError(
                "permission-denied",
                "Admin qofaaf hayyamama."
            );
        }

        const collections = [
            ["users", "user"],
            ["posts", "post"],
            ["videos", "video"],
            ["stories", "story"]
        ];

        const report = {};

        try {

            for (const [collectionName, kind] of collections) {

                let lastDocument = null;

                let scanned = 0;
                let indexed = 0;
                let deleted = 0;

                while (true) {

                    let query = db
                        .collection(collectionName)
                        .orderBy(
                            admin.firestore.FieldPath.documentId()
                        )
                        .limit(ORO_SEARCH_BATCH_SIZE);

                    if (lastDocument) {
                        query = query.startAfter(lastDocument);
                    }

                    const snapshot = await query.get();

                    if (snapshot.empty) {
                        break;
                    }

                    const batch = db.batch();

                    for (const document of snapshot.docs) {

                        const searchDocument =
                            oroBuildSearchDocument(
                                kind,
                                document.id,
                                document.data()
                            );

                        const indexRef = db
                            .collection(ORO_SEARCH_COLLECTION)
                            .doc(`${kind}_${document.id}`);

                        if (searchDocument) {
                            batch.set(
                                indexRef,
                                searchDocument
                            );

                            indexed++;

                        } else {
                            batch.delete(indexRef);
                            deleted++;
                        }

                        scanned++;
                    }

                    await batch.commit();

                    lastDocument =
                        snapshot.docs[
                            snapshot.docs.length - 1
                        ];

                    if (
                        snapshot.size <
                        ORO_SEARCH_BATCH_SIZE
                    ) {
                        break;
                    }
                }

                report[collectionName] = {
                    scanned,
                    indexed,
                    deleted
                };
            }

            console.log(
                "[ORO-SEARCH] Index rebuild completed:",
                report
            );

            return {
                success: true,
                message: "Search index successfully rebuilt.",
                report
            };

        } catch (error) {

            console.error(
                "[ORO-SEARCH] Rebuild failed:",
                error
            );

            throw new HttpsError(
                "internal",
                "Search index haaromsuun hin milkoofne."
            );
        }
    }
);


/* =====================================================
   13. SEARCH HEALTH CHECK
===================================================== */

exports.oroSearchHealth = onCall(
    {
        region: REGION,
        timeoutSeconds: 15,
        memory: "256MiB"
    },

    async request => {

        if (!request.auth) {
            throw new HttpsError(
                "unauthenticated",
                "Maaloo jalqaba seeni."
            );
        }

        try {
            const snapshot = await db
                .collection(ORO_SEARCH_COLLECTION)
                .limit(1)
                .get();

            return {
                success: true,
                function: "searchOROContent",
                region: REGION,
                indexCollection: ORO_SEARCH_COLLECTION,
                indexHasDocuments: !snapshot.empty
            };

        } catch (error) {
            console.error(
                "[ORO-SEARCH-HEALTH]",
                error
            );

            throw new HttpsError(
                "internal",
                "Search health check hin milkoofne."
            );
        }
    }
);
console.log(
    "[ORO-CONNECT] Cloud Functions initialized."
);
