import { firestore } from "../../config/firebase";
import { canonicalPushToken, pushTokenSpellings } from "./audience";
import { FieldValue, QueryDocumentSnapshot, Timestamp } from "firebase-admin/firestore";

export type NotificationSegment = 'all' | 'free' | 'athlete_pro' | 'coach';

export interface UserTokenRecord {
  uid: string;
  expoPushToken: string;
  timezone: string;
  lastWorkoutDate: Timestamp | null;
  currentStreak: number;
  name: string;
  subscriptionStatus: string | null;
  subscriptionEntitlements: string[];
  userType: string;
}

const MAX_TRANSACTION_WRITES = 500;

/** User doc update that removes the stored push token. */
export function clearedPushTokenFields() {
  return {
    expoPushToken: FieldValue.delete(),
    expoPushTokenUpdatedAt: FieldValue.delete(),
    updatedAt: new Date(),
  };
}

class NotificationModel {
  private static matchesSegment(r: UserTokenRecord, segment: NotificationSegment): boolean {
    switch (segment) {
      case 'free':
        return !r.subscriptionStatus || r.subscriptionStatus !== 'active';
      case 'athlete_pro':
        return r.subscriptionStatus === 'active' && r.subscriptionEntitlements.includes('athlete_pro');
      case 'coach':
        return r.userType === 'coach';
      default:
        return true;
    }
  }

  /**
   * Async generator that yields pages of users with a valid expoPushToken,
   * optionally filtered to a specific segment.
   */
  static async *getUsersWithTokensPaginated(
    pageSize: number = 500,
    segment: NotificationSegment = 'all'
  ): AsyncGenerator<UserTokenRecord[]> {
    // The snapshot from the page itself: it keeps the values the query orders by,
    // even if the token is removed from the doc before the next page is read.
    let cursor: QueryDocumentSnapshot | null = null;

    while (true) {
      let query = firestore
        .collection("users")
        .where("expoPushToken", "!=", null)
        .limit(pageSize);

      if (cursor) {
        query = query.startAfter(cursor);
      }

      const snapshot = await query.get();
      if (snapshot.empty) break;

      let records: UserTokenRecord[] = snapshot.docs.map((doc) => {
        const data = doc.data();
        return {
          uid: doc.id,
          expoPushToken: data.expoPushToken,
          timezone: data.timezone || "Africa/Cairo",
          lastWorkoutDate: data.statsSummary?.lastWorkoutDate || null,
          currentStreak: data.statsSummary?.currentStreak || 0,
          name: data.name || "",
          subscriptionStatus: data.subscription?.status || null,
          subscriptionEntitlements: data.subscription?.entitlements || [],
          userType: data.userType || "athlete",
        };
      });

      if (segment !== 'all') {
        records = records.filter((r) => this.matchesSegment(r, segment));
      }

      if (records.length > 0) {
        yield records;
      }

      if (snapshot.size < pageSize) break;
      cursor = snapshot.docs[snapshot.docs.length - 1];
    }
  }

  /**
   * Gives the token to this user and removes it from every other user holding
   * it, in one transaction. Throws, changing nothing, if the user does not exist.
   */
  static async upsertPushToken(uid: string, token: string): Promise<void> {
    const users = firestore.collection("users");
    const userRef = users.doc(uid);

    await firestore.runTransaction(async (transaction) => {
      const user = await transaction.get(userRef);
      // One write is kept for the caller. Holders beyond the limit are cleared by
      // later registrations.
      const holders = await transaction.get(
        users.where("expoPushToken", "in", pushTokenSpellings(token)).limit(MAX_TRANSACTION_WRITES - 1)
      );
      if (!user.exists) throw new Error("User not found");

      for (const holder of holders.docs) {
        if (holder.id !== uid) transaction.update(holder.ref, clearedPushTokenFields());
      }

      const now = new Date();
      transaction.update(userRef, {
        expoPushToken: token,
        expoPushTokenUpdatedAt: now,
        updatedAt: now,
      });
    });
  }

  static async removePushToken(uid: string): Promise<void> {
    await firestore.collection("users").doc(uid).update(clearedPushTokenFields());
  }

  /**
   * Removes the token only if it is still the user's current one, so a token
   * registered after a send started is kept. Returns whether it was removed.
   */
  static async removePushTokenIfCurrent(uid: string, token: string): Promise<boolean> {
    const userRef = firestore.collection("users").doc(uid);

    return firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(userRef);
      if (canonicalPushToken(snapshot.data()?.expoPushToken) !== canonicalPushToken(token)) return false;

      transaction.update(userRef, clearedPushTokenFields());
      return true;
    });
  }
}

export default NotificationModel;
