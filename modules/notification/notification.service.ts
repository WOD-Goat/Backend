import Expo, { ExpoPushMessage, ExpoPushTicket } from "expo-server-sdk";
import NotificationModel, { NotificationSegment } from "./model";

const expo = new Expo();
const EXPO_BATCH_SIZE = 100;

export interface NotificationResult {
  attempted: number;
  succeeded: number;
  failed: number;
  invalidTokens: string[];
}

/** A message kept together with the user and token it was built for. */
interface OutgoingMessage {
  uid: string;
  token: string;
  message: ExpoPushMessage;
}

export class NotificationService {
  static async sendBroadcast(
    title: string,
    body: string,
    data?: Record<string, unknown>
  ): Promise<NotificationResult> {
    return this.sendBroadcastToSegment(title, body, 'all', data);
  }

  static async sendBroadcastToSegment(
    title: string,
    body: string,
    segment: NotificationSegment,
    data?: Record<string, unknown>
  ): Promise<NotificationResult> {
    const result: NotificationResult = {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      invalidTokens: [],
    };

    for await (const users of NotificationModel.getUsersWithTokensPaginated(500, segment)) {
      const outgoing: OutgoingMessage[] = users
        .filter((u) => Expo.isExpoPushToken(u.expoPushToken))
        .map((u) => ({
          uid: u.uid,
          token: u.expoPushToken,
          message: {
            to: u.expoPushToken,
            title,
            body,
            data: data || {},
            sound: "default" as const,
          },
        }));

      const pageResult = await this.sendInBatches(outgoing);
      result.attempted += pageResult.attempted;
      result.succeeded += pageResult.succeeded;
      result.failed += pageResult.failed;
      result.invalidTokens.push(...pageResult.invalidTokens);
    }

    return result;
  }

  private static async sendInBatches(
    outgoing: OutgoingMessage[]
  ): Promise<NotificationResult> {
    const result: NotificationResult = {
      attempted: outgoing.length,
      succeeded: 0,
      failed: 0,
      invalidTokens: [],
    };

    if (outgoing.length === 0) return result;

    const chunks: OutgoingMessage[][] = [];
    for (let i = 0; i < outgoing.length; i += EXPO_BATCH_SIZE) {
      chunks.push(outgoing.slice(i, i + EXPO_BATCH_SIZE));
    }

    // Chunks are sent in parallel. Each keeps its own tickets, because the nth
    // ticket belongs to the nth message of that chunk only.
    const sentChunks = await Promise.all(
      chunks.map(async (chunk) => ({
        chunk,
        tickets: await expo.sendPushNotificationsAsync(chunk.map((o) => o.message)),
      }))
    );

    const unregistered: OutgoingMessage[] = [];
    for (const { chunk, tickets } of sentChunks) {
      chunk.forEach((sent, index) => {
        const ticket: ExpoPushTicket | undefined = tickets[index];
        if (ticket?.status === "ok") {
          result.succeeded++;
          return;
        }
        result.failed++;
        if (ticket?.details?.error === "DeviceNotRegistered") {
          unregistered.push(sent);
        }
      });
    }

    const removed = await Promise.all(
      unregistered.map(({ uid, token }) =>
        NotificationModel.removePushTokenIfCurrent(uid, token)
      )
    );
    result.invalidTokens.push(
      ...unregistered.filter((_, index) => removed[index]).map(({ uid }) => uid)
    );

    return result;
  }

  static normalizeToUserDate(date: Date, timezone: string): Date {
    const localeString = date.toLocaleString("en-US", { timeZone: timezone });
    const localized = new Date(localeString);
    return new Date(
      localized.getFullYear(),
      localized.getMonth(),
      localized.getDate()
    );
  }
}
