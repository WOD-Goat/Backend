/**
 * Pure shape of a stored campaign: batching, counts, response mapping and the
 * recipient list cursor. Contract: API_ENDPOINTS_SPEC.md, Admin Notification
 * Endpoints. Every response field is listed here, so push tokens cannot leak.
 * No config/firebase import, so it is unit testable.
 */
import type { DocumentData } from 'firebase-admin/firestore';
import { toInstant } from '../program/progressMapping';
import type { ExclusionReason } from './audience';

export const CAMPAIGN_TTL_MS = 15 * 60 * 1000;
/** Messages per batch doc, which is also one request to Expo. */
export const MAX_BATCH_MESSAGES = 100;
export const MAX_EXCLUDED_PER_CHUNK = 500;
/**
 * Estimated bytes of one stored chunk. Firestore allows 1 MiB per doc; the rest
 * is room for the per user results written while sending.
 */
export const MAX_CHUNK_BYTES = 400_000;
export const RECIPIENTS_PAGE_SIZE = 200;
/** A claim older than this without a recorded outcome becomes `unknown`. */
export const STALE_CLAIM_MS = 5 * 60 * 1000;

export type CampaignStatus = 'draft' | 'sending' | 'sent';
export type RecipientResult = 'pending' | 'sent' | 'failed' | 'skipped' | 'unknown';
export type RecipientKind = 'included' | 'excluded';

/** One push to one device, with every user it stands for. */
export interface CampaignMessage {
  token: string;
  uids: string[];
}

/**
 * `done`: the request was answered, or nothing was left to send.
 * `failed_request`: Expo rejected the request. `unknown`: it cannot be told
 * whether it was accepted. Only a `pending` batch is ever sent.
 */
export type BatchStatus = 'pending' | 'claimed' | 'done' | 'failed_request' | 'unknown';

/** What Expo answered for one message. */
export type TicketRecord = { status: 'ok'; id: string | null } | { status: 'error'; error: string | null };

/** What Expo reported for one accepted message. `removed`: users whose token was cleared because of it. */
export type ReceiptRecord = { status: 'ok' } | { status: 'error'; error: string | null; removed: number };

/** A failure kept for audit. Codes only: Expo error texts can quote tokens. */
export interface BatchError {
  stage: 'recheck' | 'request';
  at: Date;
  code: string | null;
  statusCode: number | null;
}

/** A batch doc once sending has started. */
export interface StoredBatch {
  index: number;
  status: BatchStatus;
  messages: CampaignMessage[];
  results: Record<string, RecipientResult>;
  claimId?: string;
  claimedAt?: unknown;
  completedAt?: Date;
  /** Same order as `messages`; null for a message without a ticket. */
  tickets?: (TicketRecord | null)[];
  /** Same order as `messages`; null until Expo has a receipt for the message. */
  receipts?: (ReceiptRecord | null)[];
  /** The latest failure. */
  error?: BatchError;
}

/** How a claimed batch ended. `results` covers every user of the batch. */
export interface BatchOutcome {
  status: Extract<BatchStatus, 'done' | 'failed_request' | 'unknown'>;
  results: Record<string, RecipientResult>;
  tickets: (TicketRecord | null)[];
  error?: BatchError;
}

export interface ExcludedEntry {
  uid: string;
  reason: ExclusionReason;
}

/** `adminNotificationCampaigns/{id}/batches/{chunkId}` as written in a draft. */
export interface DraftBatch {
  index: number;
  status: 'pending';
  messages: CampaignMessage[];
  /** By uid. A user without an entry is pending. */
  results: Record<string, RecipientResult>;
}

/** `adminNotificationCampaigns/{id}/excluded/{chunkId}`. */
export interface ExcludedChunk {
  index: number;
  users: ExcludedEntry[];
}

export interface CampaignCounts {
  matched: number;
  deliverable: number;
  devices: number;
  excludedByReason: Record<ExclusionReason, number>;
}

export interface CampaignProgress {
  total: number;
  pending: number;
  sent: number;
  failed: number;
  skipped: number;
  unknown: number;
}

/** Document ids of batches and excluded chunks, in the order they are listed. */
export function chunkId(index: number): string {
  return String(index).padStart(5, '0');
}

/**
 * Splits in order into chunks of at most `maxItems` items and `maxBytes` summed
 * size. An item larger than `maxBytes` gets a chunk of its own.
 */
export function chunkBySize<T>(
  items: readonly T[],
  maxItems: number,
  maxBytes: number,
  sizeOf: (item: T) => number
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let bytes = 0;

  for (const item of items) {
    const size = sizeOf(item);
    if (current.length > 0 && (current.length >= maxItems || bytes + size > maxBytes)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);

  return chunks;
}

/** Field names and per value overhead, rounded up. */
const ENTRY_OVERHEAD_BYTES = 48;

const stringBytes = (value: string): number => Buffer.byteLength(value, 'utf8') + 1;

/** A message is never split, so users sharing a device stay in one batch. */
export function toBatches(messages: readonly CampaignMessage[]): DraftBatch[] {
  return chunkBySize(messages, MAX_BATCH_MESSAGES, MAX_CHUNK_BYTES, ({ token, uids }) =>
    uids.reduce((sum, uid) => sum + stringBytes(uid), stringBytes(token) + ENTRY_OVERHEAD_BYTES)
  ).map((chunk, index) => ({
    index,
    status: 'pending',
    messages: chunk.map(({ token, uids }) => ({ token, uids: [...uids] })),
    results: {},
  }));
}

export function toExcludedChunks(excluded: readonly ExcludedEntry[]): ExcludedChunk[] {
  return chunkBySize(
    excluded,
    MAX_EXCLUDED_PER_CHUNK,
    MAX_CHUNK_BYTES,
    ({ uid, reason }) => stringBytes(uid) + stringBytes(reason) + ENTRY_OVERHEAD_BYTES
  ).map((users, index) => ({ index, users: users.map(({ uid, reason }) => ({ uid, reason })) }));
}

function noExclusions(): Record<ExclusionReason, number> {
  return {
    no_token: 0,
    invalid_token: 0,
    suspended: 0,
    coach_inactive: 0,
    shared_device: 0,
    changed_since_preview: 0,
  };
}

export function toCounts(
  deliverable: number,
  devices: number,
  excluded: readonly ExcludedEntry[]
): CampaignCounts {
  const excludedByReason = noExclusions();
  for (const { reason } of excluded) excludedByReason[reason]++;
  return { matched: deliverable + excluded.length, deliverable, devices, excludedByReason };
}

export function initialProgress(total: number): CampaignProgress {
  return { total, pending: total, sent: 0, failed: 0, skipped: 0, unknown: 0 };
}

/** Campaign progress after the results of one batch change from `before` to `after`. */
export function moveProgress(
  progress: CampaignProgress,
  before: StoredBatch,
  after: StoredBatch
): CampaignProgress {
  const next = { ...progress };
  const count = (batch: StoredBatch, step: 1 | -1) => {
    for (const entry of chunkEntries('included', batch)) {
      if ('result' in entry) next[entry.result] += step;
    }
  };
  count(before, -1);
  count(after, 1);
  return next;
}

/** One result per user, taken from the message that stands for the user. */
export function resultsFor(
  messages: readonly CampaignMessage[],
  resultOf: (messageIndex: number) => RecipientResult
): Record<string, RecipientResult> {
  return Object.fromEntries(
    messages.flatMap(({ uids }, index) => uids.map((uid) => [uid, resultOf(index)]))
  );
}

/** Whether a claim is too old to still be waiting for its outcome. An unreadable time is. */
export function isStaleClaim(claimedAt: unknown, now: Date): boolean {
  const claimed = toInstant(claimedAt);
  return claimed === null || now.getTime() - claimed.getTime() > STALE_CLAIM_MS;
}

export interface SendConfirmation {
  confirmToken: unknown;
  recipientCount: unknown;
}

export type SendRejection = 'CAMPAIGN_NOT_DRAFT' | 'CAMPAIGN_EXPIRED' | 'CONFIRMATION_MISMATCH';

/** Why a stored campaign cannot be sent, checked in the order of the spec; null if it can. */
export function checkSend(
  campaign: DocumentData,
  { confirmToken, recipientCount }: SendConfirmation,
  now: Date
): SendRejection | null {
  if (campaign.status !== 'draft') return 'CAMPAIGN_NOT_DRAFT';
  const expiresAt = toInstant(campaign.expiresAt);
  if (expiresAt === null || now.getTime() >= expiresAt.getTime()) return 'CAMPAIGN_EXPIRED';
  if (
    typeof confirmToken !== 'string' ||
    confirmToken !== campaign.confirmToken ||
    typeof recipientCount !== 'number' ||
    recipientCount !== campaign.counts.deliverable
  ) {
    return 'CONFIRMATION_MISMATCH';
  }
  return null;
}

/** Receipts are available this long after a campaign is complete. */
export const RECEIPT_DELAY_MS = 15 * 60 * 1000;

/**
 * Why delivery cannot be checked yet, or null if it can. `availableAt` is null
 * while sending is not finished.
 */
export function checkReceiptsReady(campaign: DocumentData, now: Date): { availableAt: string | null } | null {
  const completedAt = campaign.status === 'sent' ? toInstant(campaign.completedAt) : null;
  if (completedAt === null) return { availableAt: null };
  const availableAt = new Date(completedAt.getTime() + RECEIPT_DELAY_MS);
  return now.getTime() < availableAt.getTime() ? { availableAt: availableAt.toISOString() } : null;
}

export interface ReceiptTotals {
  delivered: number;
  errors: number;
  tokensRemoved: number;
  pending: number;
}

/** Totals over the stored tickets and receipts of the batches. Only accepted messages count. */
export function receiptTotals(batches: readonly Pick<StoredBatch, 'tickets' | 'receipts'>[]): ReceiptTotals {
  const totals: ReceiptTotals = { delivered: 0, errors: 0, tokensRemoved: 0, pending: 0 };
  for (const { tickets = [], receipts = [] } of batches) {
    tickets.forEach((ticket, index) => {
      if (ticket?.status !== 'ok' || ticket.id === null) return;
      const receipt = receipts[index];
      if (!receipt) totals.pending++;
      else if (receipt.status === 'ok') totals.delivered++;
      else {
        totals.errors++;
        totals.tokensRemoved += receipt.removed;
      }
    });
  }
  return totals;
}

/** Logs without the error object, which could quote stored values such as push tokens. */
export function logFailure(action: string, error: unknown): void {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  console.error(`${action} error: ${String(name)} (code ${String(code)})`);
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const isoDate = (value: unknown): string | null => toInstant(value)?.toISOString() ?? null;

export function toCampaignUser(userId: string, user: DocumentData | undefined) {
  return { userId, name: text(user?.name), email: text(user?.email) };
}

/** The Get Campaign response. `confirmToken` is left out on purpose. */
export function toCampaignView(id: string, campaign: DocumentData) {
  const { audience, counts, progress } = campaign;
  return {
    id,
    status: campaign.status as CampaignStatus,
    audience:
      audience.type === 'users'
        ? { type: audience.type as string, userIds: audience.userIds as string[] }
        : { type: audience.type as string },
    title: text(campaign.title),
    body: text(campaign.body),
    createdBy: text(campaign.createdBy),
    createdAt: isoDate(campaign.createdAt),
    expiresAt: isoDate(campaign.expiresAt),
    sendStartedAt: isoDate(campaign.sendStartedAt),
    completedAt: isoDate(campaign.completedAt),
    counts: counts as CampaignCounts,
    progress: progress as CampaignProgress,
  };
}

/** A row of the recipient list before the user's name and email are added. */
export type ListedEntry =
  | { uid: string; result: RecipientResult }
  | { uid: string; reason: ExclusionReason };

/** The rows of one stored chunk, without tokens. */
export function chunkEntries(kind: RecipientKind, chunk: DocumentData): ListedEntry[] {
  if (kind === 'excluded') {
    return (chunk as ExcludedChunk).users.map(({ uid, reason }) => ({ uid, reason }));
  }
  const { messages, results } = chunk as Pick<DraftBatch, 'messages' | 'results'>;
  return messages.flatMap(({ uids }) =>
    uids.map((uid) => ({
      uid,
      // Own keys only: a uid such as `constructor` is a valid doc id.
      result: results && Object.prototype.hasOwnProperty.call(results, uid) ? results[uid] : 'pending',
    }))
  );
}

export interface ListPosition {
  chunk: number;
  offset: number;
}

export function encodeListCursor(kind: RecipientKind, { chunk, offset }: ListPosition): string {
  return `${kind}:${chunk}:${offset}`;
}

/** The position a cursor of this list points at; any other value is the start. */
export function parseListCursor(kind: RecipientKind, value: unknown, chunkCount: number): ListPosition {
  const start = { chunk: 0, offset: 0 };
  if (typeof value !== 'string') return start;

  const match = /^(included|excluded):(\d{1,9}):(\d{1,9})$/.exec(value);
  if (!match || match[1] !== kind) return start;

  const chunk = Number(match[2]);
  return chunk < chunkCount ? { chunk, offset: Number(match[3]) } : start;
}
