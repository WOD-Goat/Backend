"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.midnightStreakReset = exports.streakReminder = exports.publishWorkoutNotifications = void 0;
const scheduler_1 = require("firebase-functions/v2/scheduler");
const firebase_functions_1 = require("firebase-functions");
const admin = __importStar(require("firebase-admin"));
const expo_server_sdk_1 = __importDefault(require("expo-server-sdk"));
admin.initializeApp();
const db = admin.firestore();
const expo = new expo_server_sdk_1.default();
const EXPO_BATCH_SIZE = 100;
const PAGE_SIZE = 500;
const DEFAULT_TIMEZONE = "Africa/Cairo";
// Keep in step with modules/streak/streak.rules.ts (separate package).
const MAX_REST_DAYS = 2;
const MAX_GAP_DAYS = MAX_REST_DAYS + 1;
// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────
function normalizeToUserDate(date, timezone) {
    const localeString = date.toLocaleString("en-US", { timeZone: timezone });
    const localized = new Date(localeString);
    return new Date(localized.getFullYear(), localized.getMonth(), localized.getDate());
}
// ─────────────────────────────────────────────
// BATCH SENDER
// ─────────────────────────────────────────────
async function sendInBatches(messages, tokenToUid) {
    const stats = { succeeded: 0, failed: 0 };
    if (messages.length === 0)
        return stats;
    const chunks = [];
    for (let i = 0; i < messages.length; i += EXPO_BATCH_SIZE) {
        chunks.push(messages.slice(i, i + EXPO_BATCH_SIZE));
    }
    // Chunks are sent in parallel. Each keeps its own tickets: the nth ticket of
    // a chunk belongs to the nth message of that same chunk, not to completion order.
    // Never throws, so a push failure cannot stop the caller's writes.
    const sentChunks = await Promise.all(chunks.map(async (chunk) => {
        let tickets;
        try {
            tickets = await expo.sendPushNotificationsAsync(chunk);
        }
        catch (err) {
            firebase_functions_1.logger.error("Push send failed", { error: String(err) });
            tickets = chunk.map(() => ({ status: "error", message: String(err) }));
        }
        return { chunk, tickets };
    }));
    const unregistered = [];
    for (const { chunk, tickets } of sentChunks) {
        chunk.forEach((message, index) => {
            var _a;
            const ticket = tickets[index];
            if ((ticket === null || ticket === void 0 ? void 0 : ticket.status) === "ok") {
                stats.succeeded++;
                return;
            }
            stats.failed++;
            const token = message.to;
            const uid = tokenToUid.get(token);
            if (((_a = ticket === null || ticket === void 0 ? void 0 : ticket.details) === null || _a === void 0 ? void 0 : _a.error) === "DeviceNotRegistered" && uid) {
                unregistered.push({ uid, token });
            }
        });
    }
    // Clean up stale tokens, only where the user still holds the token that failed
    // (they may have registered a new device since the message was built).
    if (unregistered.length > 0) {
        const { FieldValue } = admin.firestore;
        const removed = await Promise.all(unregistered.map(({ uid, token }) => db.runTransaction(async (tx) => {
            var _a;
            const ref = db.collection("users").doc(uid);
            const snap = await tx.get(ref);
            if (!snap.exists || ((_a = snap.data()) === null || _a === void 0 ? void 0 : _a.expoPushToken) !== token)
                return false;
            tx.update(ref, {
                expoPushToken: FieldValue.delete(),
                updatedAt: new Date(),
            });
            return true;
        })));
        firebase_functions_1.logger.info(`Removed ${removed.filter(Boolean).length} stale push token(s)`);
    }
    return stats;
}
// ─────────────────────────────────────────────
// SCHEDULED FUNCTION — runs daily at 18:00 UTC
// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
// SCHEDULED FUNCTION — runs daily at 00:05 UTC
// publishedAt is stored as midnight UTC (new Date("YYYY-MM-DD")), so firing 5 minutes
// after UTC midnight reliably catches any workout whose publish date just arrived.
// Requires a Firestore composite index: collectionGroup("workouts"), notificationSent ASC, publishedAt ASC
// ─────────────────────────────────────────────
exports.publishWorkoutNotifications = (0, scheduler_1.onSchedule)({ schedule: "5 0 * * *" }, async (_event) => {
    var _a, _b, _c, _d;
    firebase_functions_1.logger.info("publishWorkoutNotifications job started");
    const now = admin.firestore.Timestamp.now();
    // Find all group workouts that have just become published but not yet notified
    const snapshot = await db
        .collectionGroup("workouts")
        .where("notificationSent", "==", false)
        .where("publishedAt", "<=", now)
        .get();
    if (snapshot.empty) {
        firebase_functions_1.logger.info("No newly published workouts found");
        return;
    }
    firebase_functions_1.logger.info(`Found ${snapshot.size} newly published workout(s)`);
    for (const doc of snapshot.docs) {
        const data = doc.data();
        // Path is groups/{groupId}/workouts/{workoutId}
        const groupId = (_a = doc.ref.parent.parent) === null || _a === void 0 ? void 0 : _a.id;
        if (!groupId)
            continue;
        const groupDoc = await db.collection("groups").doc(groupId).get();
        if (!groupDoc.exists)
            continue;
        const group = groupDoc.data();
        const memberIds = (_b = group.memberIds) !== null && _b !== void 0 ? _b : [];
        if (memberIds.length === 0)
            continue;
        // Fetch push tokens for all members
        const userDocs = await Promise.all(memberIds.map((uid) => db.collection("users").doc(uid).get()));
        const messages = [];
        const tokenToUid = new Map();
        for (const userDoc of userDocs) {
            if (!userDoc.exists)
                continue;
            const token = (_c = userDoc.data()) === null || _c === void 0 ? void 0 : _c.expoPushToken;
            if (!token || !expo_server_sdk_1.default.isExpoPushToken(token))
                continue;
            tokenToUid.set(token, userDoc.id);
            const scheduledFor = (_d = data.scheduledFor) !== null && _d !== void 0 ? _d : null;
            const dateStr = scheduledFor
                ? scheduledFor.toDate().toLocaleDateString()
                : "an upcoming date";
            messages.push({
                to: token,
                title: `New Workout in ${group.name}`,
                body: `${data.title || "A new workout"} is scheduled for ${dateStr}. Go crush it!`,
                sound: "default",
                data: { groupId, workoutId: doc.id },
            });
        }
        await sendInBatches(messages, tokenToUid);
        // Mark as notified so this workout isn't picked up again
        await doc.ref.update({ notificationSent: true });
    }
    firebase_functions_1.logger.info("publishWorkoutNotifications job completed");
});
exports.streakReminder = (0, scheduler_1.onSchedule)({ schedule: "0 20 * * *", timeZone: "Africa/Cairo" }, async (_event) => {
    var _a, _b, _c;
    firebase_functions_1.logger.info("Streak reminder job started");
    try {
        let totalAttempted = 0;
        let totalSucceeded = 0;
        let totalFailed = 0;
        let lastDoc = null;
        while (true) {
            let query = db
                .collection("users")
                .where("statsSummary.currentStreak", ">", 0)
                .limit(PAGE_SIZE);
            // The snapshot keeps the values it was read with, so paging is not
            // affected by the streaks this job resets.
            if (lastDoc) {
                query = query.startAfter(lastDoc);
            }
            const snapshot = await query.get();
            if (snapshot.empty)
                break;
            const reminderMessages = [];
            const reminderTokenToUid = new Map();
            const brokenStreakMessages = [];
            const brokenStreakTokenToUid = new Map();
            const brokenStreakUids = [];
            for (const doc of snapshot.docs) {
                const data = doc.data();
                const token = data.expoPushToken;
                const tz = data.timezone || DEFAULT_TIMEZONE;
                const lastWorkoutDate = ((_a = data.statsSummary) === null || _a === void 0 ? void 0 : _a.lastWorkoutDate) || null;
                const streak = (_c = (_b = data.statsSummary) === null || _b === void 0 ? void 0 : _b.currentStreak) !== null && _c !== void 0 ? _c : 0;
                if (!lastWorkoutDate)
                    continue;
                const todayInTZ = normalizeToUserDate(new Date(), tz);
                const lastDayInTZ = normalizeToUserDate(lastWorkoutDate.toDate(), tz);
                const diff = Math.floor((todayInTZ.getTime() - lastDayInTZ.getTime()) / (1000 * 60 * 60 * 24));
                const hasToken = token && expo_server_sdk_1.default.isExpoPushToken(token);
                if (diff >= 1 && diff <= MAX_GAP_DAYS) {
                    if (hasToken) {
                        reminderTokenToUid.set(token, doc.id);
                        reminderMessages.push({
                            to: token,
                            title: diff === MAX_GAP_DAYS ? "Last chance! ⚠️" : "Don't break your streak! 🔥",
                            body: diff === MAX_GAP_DAYS
                                ? `Work out today or your ${streak}-day streak is gone!`
                                : `You haven't worked out yet today. Keep your ${streak}-day streak alive!`,
                            sound: "default",
                            data: { type: "streak_reminder" },
                        });
                    }
                }
                else if (diff > MAX_GAP_DAYS) {
                    brokenStreakUids.push(doc.id);
                    if (hasToken) {
                        brokenStreakTokenToUid.set(token, doc.id);
                        brokenStreakMessages.push({
                            to: token,
                            title: "Your streak ended 😔",
                            body: `Your ${streak}-day streak is over. Start a new one today — you've got this!`,
                            sound: "default",
                            data: { type: "streak_ended" },
                        });
                    }
                }
            }
            totalAttempted += reminderMessages.length;
            const reminderStats = await sendInBatches(reminderMessages, reminderTokenToUid);
            totalSucceeded += reminderStats.succeeded;
            totalFailed += reminderStats.failed;
            if (brokenStreakUids.length > 0) {
                const batch = db.batch();
                for (const uid of brokenStreakUids) {
                    batch.update(db.collection("users").doc(uid), {
                        "statsSummary.currentStreak": 0,
                        updatedAt: new Date(),
                    });
                }
                await batch.commit();
                firebase_functions_1.logger.info(`Reset streak for ${brokenStreakUids.length} user(s)`);
                totalAttempted += brokenStreakMessages.length;
                const brokenStats = await sendInBatches(brokenStreakMessages, brokenStreakTokenToUid);
                totalSucceeded += brokenStats.succeeded;
                totalFailed += brokenStats.failed;
            }
            if (snapshot.size < PAGE_SIZE)
                break;
            lastDoc = snapshot.docs[snapshot.docs.length - 1];
        }
        firebase_functions_1.logger.info("Streak reminder job completed", {
            attempted: totalAttempted,
            succeeded: totalSucceeded,
            failed: totalFailed,
        });
    }
    catch (err) {
        firebase_functions_1.logger.error("Streak reminder job failed", { error: String(err) });
        throw err;
    }
});
// ─────────────────────────────────────────────
// SCHEDULED FUNCTION — runs daily at midnight Cairo time
// Resets currentStreak once MAX_REST_DAYS rest days and the day after them have
// passed without a workout.
// ─────────────────────────────────────────────
exports.midnightStreakReset = (0, scheduler_1.onSchedule)({ schedule: "0 0 * * *", timeZone: "Africa/Cairo" }, async (_event) => {
    var _a, _b, _c;
    firebase_functions_1.logger.info("midnightStreakReset job started");
    let totalReset = 0;
    let lastDoc = null;
    while (true) {
        let query = db
            .collection("users")
            .where("statsSummary.currentStreak", ">", 0)
            .limit(PAGE_SIZE);
        if (lastDoc) {
            query = query.startAfter(lastDoc);
        }
        const snapshot = await query.get();
        if (snapshot.empty)
            break;
        const brokenMessages = [];
        const brokenTokenToUid = new Map();
        const brokenUids = [];
        for (const doc of snapshot.docs) {
            const data = doc.data();
            const tz = data.timezone || DEFAULT_TIMEZONE;
            const lastWorkoutDate = ((_a = data.statsSummary) === null || _a === void 0 ? void 0 : _a.lastWorkoutDate) || null;
            const streak = (_c = (_b = data.statsSummary) === null || _b === void 0 ? void 0 : _b.currentStreak) !== null && _c !== void 0 ? _c : 0;
            if (!lastWorkoutDate)
                continue;
            const todayInTZ = normalizeToUserDate(new Date(), tz);
            const lastDayInTZ = normalizeToUserDate(lastWorkoutDate.toDate(), tz);
            const diff = Math.floor((todayInTZ.getTime() - lastDayInTZ.getTime()) / (1000 * 60 * 60 * 24));
            if (diff <= MAX_GAP_DAYS)
                continue;
            brokenUids.push(doc.id);
            const token = data.expoPushToken;
            if (token && expo_server_sdk_1.default.isExpoPushToken(token)) {
                brokenTokenToUid.set(token, doc.id);
                brokenMessages.push({
                    to: token,
                    title: "Your streak ended 😔",
                    body: `Your ${streak}-day streak is over. Start a new one today — you've got this!`,
                    sound: "default",
                    data: { type: "streak_ended" },
                });
            }
        }
        if (brokenUids.length > 0) {
            const batch = db.batch();
            for (const uid of brokenUids) {
                batch.update(db.collection("users").doc(uid), {
                    "statsSummary.currentStreak": 0,
                    updatedAt: new Date(),
                });
            }
            await batch.commit();
            totalReset += brokenUids.length;
            firebase_functions_1.logger.info(`Reset streak for ${brokenUids.length} user(s)`);
            await sendInBatches(brokenMessages, brokenTokenToUid);
        }
        if (snapshot.size < PAGE_SIZE)
            break;
        lastDoc = snapshot.docs[snapshot.docs.length - 1];
    }
    firebase_functions_1.logger.info("midnightStreakReset job completed", { totalReset });
});
//# sourceMappingURL=index.js.map