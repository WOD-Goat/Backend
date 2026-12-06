/**
 * Checks the Expo receipts of a finished campaign. Receipts are stored per
 * message as soon as Expo has one, so the call can be repeated: a message is
 * resolved once, its token is removed once, and Expo's 24 hour limit on
 * receipts does not lose results. A failed request only leaves its messages
 * pending. Push tokens and error objects are never logged.
 */
import Expo, { type ExpoPushReceipt } from 'expo-server-sdk';
import { logFailure, receiptTotals, type ReceiptRecord, type ReceiptTotals, type StoredBatch } from './campaign';
import CampaignModel from './campaignModel';
import NotificationModel from './model';

export interface ReceiptSettings {
  now: () => Date;
  /** One call is one request to Expo for at most one chunk of ids. */
  fetch: (ids: string[]) => Promise<Record<string, ExpoPushReceipt | undefined>>;
  /** Splits ids into the chunks Expo accepts. */
  chunk: (ids: string[]) => string[][];
  /** An unanswered request is given up; its messages stay pending. */
  timeoutMs: number;
  parallelRequests: number;
}

export const receiptSettings: ReceiptSettings = {
  now: () => new Date(),
  fetch: (ids) => new Expo().getPushNotificationReceiptsAsync(ids),
  chunk: (ids) => new Expo().chunkPushNotificationReceiptIds(ids),
  timeoutMs: 10_000,
  parallelRequests: 3,
};

/** An Expo error code or similar identifier; anything else (free text) is dropped. */
const errorCode = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : null;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out')), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Receipts by id; a chunk that fails is logged and left out. */
async function fetchReceipts(ids: string[]): Promise<Map<string, ExpoPushReceipt>> {
  const found = new Map<string, ExpoPushReceipt>();
  const queue = receiptSettings.chunk(ids);

  const worker = async () => {
    for (let chunk = queue.shift(); chunk; chunk = queue.shift()) {
      try {
        const receipts = await withTimeout(receiptSettings.fetch(chunk), receiptSettings.timeoutMs);
        for (const id of chunk) {
          const receipt = receipts?.[id];
          if (receipt?.status === 'ok' || receipt?.status === 'error') found.set(id, receipt);
        }
      } catch (error) {
        logFailure('fetchCampaignReceipts', error);
      }
    }
  };
  await Promise.all(Array.from({ length: receiptSettings.parallelRequests }, worker));
  return found;
}

/** Clears the tokens a dead receipt reports, if still current. Returns the users cleared, or null if it failed. */
async function removeTokens(token: string, uids: readonly string[]): Promise<number | null> {
  let removed = 0;
  let failed = false;
  await Promise.all(
    uids.map(async (uid) => {
      try {
        if (await NotificationModel.removePushTokenIfCurrent(uid, token)) removed++;
      } catch (error) {
        logFailure('removeDeadPushToken', error);
        failed = true;
      }
    })
  );
  return failed ? null : removed;
}

/**
 * Resolves the messages of `batch` that have a receipt now and stores them.
 * A message whose token could not be removed stays unresolved, to be retried.
 */
async function resolveBatch(
  id: string,
  batch: StoredBatch,
  found: Map<string, ExpoPushReceipt>
): Promise<StoredBatch> {
  const tickets = batch.tickets ?? [];
  const receipts: (ReceiptRecord | null)[] = batch.messages.map((_m, index) => batch.receipts?.[index] ?? null);
  let changed = false;

  for (const [index, message] of batch.messages.entries()) {
    const ticket = tickets[index];
    if (receipts[index] || ticket?.status !== 'ok' || ticket.id === null) continue;
    const receipt = found.get(ticket.id);
    if (!receipt) continue;

    if (receipt.status === 'ok') {
      receipts[index] = { status: 'ok' };
    } else {
      const error = errorCode(receipt.details?.error);
      const removed = error === 'DeviceNotRegistered' ? await removeTokens(message.token, message.uids) : 0;
      if (removed === null) continue;
      receipts[index] = { status: 'error', error, removed };
    }
    changed = true;
  }

  if (!changed) return batch;
  await CampaignModel.saveReceipts(id, batch.index, receipts);
  return { ...batch, receipts };
}

/**
 * Fetches the receipts that are still missing, stores them and returns the
 * totals over the whole campaign. A batch that cannot be stored is left as it
 * was (its messages count as pending) and logged.
 */
export async function checkReceipts(id: string): Promise<ReceiptTotals> {
  const batches = await CampaignModel.listBatches(id);
  const missing = batches.flatMap(({ tickets = [], receipts = [] }) =>
    tickets.flatMap((ticket, index) => (ticket?.status === 'ok' && ticket.id !== null && !receipts[index] ? [ticket.id] : []))
  );

  if (missing.length > 0) {
    const found = await fetchReceipts([...new Set(missing)]);
    for (const [position, batch] of batches.entries()) {
      try {
        batches[position] = await resolveBatch(id, batch, found);
      } catch (error) {
        logFailure('saveCampaignReceipts', error);
      }
    }
  }

  const totals = receiptTotals(batches);
  await CampaignModel.saveReceiptTotals(id, totals, receiptSettings.now());
  return totals;
}
