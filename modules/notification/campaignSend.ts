/**
 * Sends the pending batches of a campaign that is `sending`.
 *
 * No device is sent a campaign twice: a batch is claimed in a transaction before
 * Expo is called, and only a batch for which Expo was not called ever goes back
 * to `pending`. Users are re-read before their batch is sent, so the frozen list
 * can only shrink. Push tokens and error objects are never logged.
 */
import { randomUUID } from 'crypto';
import Expo, { type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk';
import type { DocumentData } from 'firebase-admin/firestore';
import { canonicalPushToken, classifyRecipient, resolveSharedDevices, type Audience, type Recipient } from './audience';
import {
  isStaleClaim,
  logFailure,
  resultsFor,
  type BatchError,
  type BatchOutcome,
  type CampaignMessage,
  type StoredBatch,
  type TicketRecord,
} from './campaign';
import CampaignModel from './campaignModel';
import NotificationModel from './model';
import { readPickedUsers, readTokenHolders } from './recipients';

export interface SendSettings {
  now: () => Date;
  /** One call is one request to Expo; tickets come back in message order. */
  push: (messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>;
  /** No batch is claimed this long after the call started. */
  claimBudgetMs: number;
  /** Expo is not called this long after the call started; the batch is released. */
  sendDeadlineMs: number;
  /** An unanswered request is given up as `unknown`. */
  sendTimeoutMs: number;
  parallelBatches: number;
  /** Waits between attempts to store a batch result; one entry per retry. */
  storeRetryDelaysMs: number[];
  sleep: (ms: number) => Promise<void>;
}

/**
 * sendDeadlineMs + sendTimeoutMs stays below the 60 s limit of the function.
 *
 * A new client per request: a shared one queues requests beyond its concurrency
 * limit, which could send long after the re-check. The library sends the array
 * as one request (it does not split it) and repeats it only after a 429, at most
 * twice. The timeout covers those repeats.
 */
export const sendSettings: SendSettings = {
  now: () => new Date(),
  push: (messages) => new Expo().sendPushNotificationsAsync(messages),
  claimBudgetMs: 35_000,
  sendDeadlineMs: 40_000,
  sendTimeoutMs: 12_000,
  parallelBatches: 3,
  storeRetryDelaysMs: [200, 800, 2_000],
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface Run {
  id: string;
  campaign: DocumentData;
  /** Admin email, for the status history. */
  by: string | null;
  elapsedMs: () => number;
}

/** An Expo error code or similar identifier; anything else (free text) is dropped. */
const errorCode = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : null;

function batchError(stage: BatchError['stage'], error: unknown): BatchError {
  const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
  return {
    stage,
    at: sendSettings.now(),
    code: typeof code === 'number' ? String(code) : errorCode(code),
    statusCode: typeof statusCode === 'number' ? statusCode : null,
  };
}

/**
 * Per message, whether it may still be sent: every user it stands for exists, is
 * still in the audience with this token, and nobody else holds the token. Throws
 * if anything cannot be read.
 */
async function recheckMessages(messages: readonly CampaignMessage[], audience: Audience): Promise<boolean[]> {
  const { found } = await readPickedUsers(messages.flatMap(({ uids }) => uids));
  const users = new Map(found.map(({ uid, data }) => [uid, data]));
  const now = sendSettings.now();

  const candidates: Recipient[] = [];
  for (const { token, uids } of messages) {
    for (const uid of uids) {
      const user = users.get(uid);
      if (!user) continue;
      const result = classifyRecipient(uid, user, audience, now);
      if (result.outcome === 'eligible' && result.token === canonicalPushToken(token)) {
        candidates.push({ uid, token: result.token });
      }
    }
  }

  // Read after the users, so it is the latest view of who holds each token.
  const holders = await readTokenHolders([...new Set(candidates.map(({ token }) => token))]);
  const usable = new Set(resolveSharedDevices(candidates, holders).recipients.map(({ uid }) => uid));
  return messages.map(({ uids }) => uids.every((uid) => usable.has(uid)));
}

/** Rejects after `ms`. The request itself cannot be aborted and may still arrive. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Timed out'), { code: 'TIMEOUT' })), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function toTicketRecord(ticket: ExpoPushTicket): TicketRecord {
  return ticket.status === 'ok'
    ? { status: 'ok', id: typeof ticket.id === 'string' ? ticket.id : null }
    : { status: 'error', error: errorCode(ticket.details?.error) };
}

/**
 * One request for the messages that passed the re-check. Anything that goes
 * wrong with the request ends the batch: it is not sent again.
 */
async function deliver(run: Run, batch: StoredBatch, passed: readonly boolean[]): Promise<BatchOutcome> {
  const { id: campaignId, campaign } = run;
  // Positions in `batch.messages` of the messages sent; ticket n belongs to the nth.
  const sent = batch.messages.flatMap((_message, index) => (passed[index] ? [index] : []));
  const tickets: (TicketRecord | null)[] = batch.messages.map(() => null);

  const outcome = (status: BatchOutcome['status'], error?: BatchError): BatchOutcome => ({
    status,
    tickets,
    results: resultsFor(batch.messages, (index) => {
      if (!passed[index]) return 'skipped';
      if (status === 'failed_request') return 'failed';
      const ticket = tickets[index];
      if (!ticket) return 'unknown';
      return ticket.status === 'ok' ? 'sent' : 'failed';
    }),
    ...(error && { error }),
  });

  if (sent.length === 0) return outcome('done');

  try {
    const answered = await withTimeout(
      sendSettings.push(
        sent.map((index) => ({
          to: batch.messages[index].token,
          title: campaign.title,
          body: campaign.body,
          sound: 'default' as const,
          data: { type: 'admin_campaign', campaignId },
        }))
      ),
      sendSettings.sendTimeoutMs
    );
    if (!Array.isArray(answered) || answered.length !== sent.length) {
      // Tickets cannot be matched to messages.
      return outcome('unknown', batchError('request', { code: 'TICKET_COUNT_MISMATCH' }));
    }
    answered.forEach((ticket, position) => {
      // An unreadable ticket leaves its message unknown.
      if (ticket?.status === 'ok' || ticket?.status === 'error') {
        tickets[sent[position]] = toTicketRecord(ticket);
      }
    });
    return outcome('done');
  } catch (error) {
    logFailure('sendCampaignBatch', error);
    const failure = batchError('request', error);
    const { statusCode } = failure;
    // A 4xx answer refuses the whole request. After a 408 that is not certain.
    const refused = statusCode !== null && statusCode >= 400 && statusCode < 500 && statusCode !== 408;
    return outcome(refused ? 'failed_request' : 'unknown', failure);
  }
}

/** Best effort: the results are already stored and do not depend on this. */
async function removeDeadTokens(
  messages: readonly CampaignMessage[],
  tickets: readonly (TicketRecord | null)[]
): Promise<void> {
  const dead = messages.filter((_message, index) => {
    const ticket = tickets[index];
    return ticket?.status === 'error' && ticket.error === 'DeviceNotRegistered';
  });
  await Promise.all(
    dead.flatMap(({ token, uids }) =>
      uids.map(async (uid) => {
        try {
          await NotificationModel.removePushTokenIfCurrent(uid, token);
        } catch (error) {
          logFailure('removeDeadPushToken', error);
        }
      })
    )
  );
}

/**
 * Expo has been called, so the batch is never sent again. The result is stored
 * with a few retries. If that still fails the batch stays `claimed` and becomes
 * `unknown` once its claim is stale; the call does not fail, so the campaign is
 * answered as `sending` and `continue` resolves it.
 */
async function storeOutcome(run: Run, index: number, claimId: string, outcome: BatchOutcome): Promise<void> {
  const delays = sendSettings.storeRetryDelaysMs;
  for (let attempt = 0; ; attempt++) {
    try {
      await CampaignModel.completeBatch(run.id, index, claimId, outcome, sendSettings.now(), run.by);
      return;
    } catch (error) {
      logFailure('completeCampaignBatch', error);
      if (attempt >= delays.length) return;
      await sendSettings.sleep(delays[attempt]);
    }
  }
}

async function processBatch(run: Run, batch: StoredBatch, claimId: string): Promise<void> {
  const { id } = run;
  let passed: boolean[];
  try {
    passed = await recheckMessages(batch.messages, run.campaign.audience);
  } catch (error) {
    // Expo has not been called, so the batch can safely be tried again.
    try {
      await CampaignModel.releaseBatch(id, batch.index, claimId, batchError('recheck', error));
    } catch (releaseError) {
      logFailure('releaseCampaignBatch', releaseError);
    }
    throw error;
  }

  // Too late to wait for an answer within this call: leave it for the next one.
  if (passed.includes(true) && run.elapsedMs() >= sendSettings.sendDeadlineMs) {
    await CampaignModel.releaseBatch(id, batch.index, claimId);
    return;
  }

  const outcome = await deliver(run, batch, passed);
  await storeOutcome(run, batch.index, claimId, outcome);
  await removeDeadTokens(batch.messages, outcome.tickets);
}

/**
 * Expires stale claims, then sends pending batches until none is left or the
 * time budget is used. Rejects, after the batches in progress have finished, if
 * one of them could not be re-checked or stored.
 *
 * @param campaign the stored campaign, already moved to `sending`
 * @param startedAt when the request started, which the time limits count from
 */
export async function sendPendingBatches(
  id: string,
  campaign: DocumentData,
  by: string | null,
  startedAt: Date
): Promise<void> {
  const run: Run = {
    id,
    campaign,
    by,
    elapsedMs: () => sendSettings.now().getTime() - startedAt.getTime(),
  };

  const states = await CampaignModel.listBatchStates(id);
  for (const { index, status, claimedAt } of states) {
    const now = sendSettings.now();
    if (status === 'claimed' && isStaleClaim(claimedAt, now)) {
      await CampaignModel.expireClaim(id, index, now, by);
    }
  }

  const queue = states.filter(({ status }) => status === 'pending').map(({ index }) => index);
  let stopped = false;

  const worker = async () => {
    try {
      while (!stopped && run.elapsedMs() < sendSettings.claimBudgetMs) {
        const index = queue.shift();
        if (index === undefined) return;
        const claimId = randomUUID();
        const batch = await CampaignModel.claimBatch(id, index, claimId, sendSettings.now());
        // Null: another call has it.
        if (batch) await processBatch(run, batch, claimId);
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  };

  const workers = await Promise.allSettled(Array.from({ length: sendSettings.parallelBatches }, worker));
  for (const result of workers) {
    if (result.status === 'rejected') throw result.reason;
  }
}
