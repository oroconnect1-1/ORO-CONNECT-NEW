

const {
    onCall,
    HttpsError
} = require("firebase-functions/v2/https");

const {
    onDocumentCreated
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
                uid,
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
                "Supabase authentication mirkaneessuun hin milkoofne."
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

        try {
            await sendORONotification(
                notificationId,
                data
            );

        } catch (error) {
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
                    {
                        roomID,
                        receiverUID
                    }
                );

                return;
            }

            const isVideo =
                call.type === "video";

            const title = isVideo
                ? "ORO-CONNECT 📹"
                : "ORO-CONNECT 📞";

            const body = isVideo
                ? "Bilbila viidiyoo siif bilbileera."
                : "Bilbila sagalee siif bilbileera.";

            // Data-only push:
            // Service Worker notification agarsiisa.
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

                console.log(
                    "[ORO-CALL] Incoming call push processed:",
                    {
                        roomID,
                        receiverUID
                    }
                );

            } catch (error) {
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
/* =====================================================
   13. INITIALIZATION LOG
===================================================== */

console.log(
    "[ORO-CONNECT] Cloud Functions initialized."
);
