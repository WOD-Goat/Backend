/**
 * Storage of admin campaigns. The batch docs hold push tokens: map what is read
 * here through ./campaign before answering, and never log it.
 *
 * adminNotificationCampaigns/{id}                     campaign (CampaignDoc)
 * adminNotificationCampaigns/{id}/batches/{chunkId}   frozen messages (DraftBatch,
 *                                                     StoredBatch once sending)
 * adminNotificationCampaigns/{id}/excluded/{chunkId}  excluded users (ExcludedChunk)
 */
import type { DocumentData, Transaction } from 'firebase-admin/firestore';
import { firestore } from '../../config/firebase';
import type { Audience } from './audience';
import {
  checkSend,
  chunkId,
  isStaleClaim,
  moveProgress,
  resultsFor,
  type BatchError,
  type BatchOutcome,
  type BatchStatus,
  type CampaignCounts,
  type CampaignProgress,
  type CampaignStatus,
  type DraftBatch,
  type ExcludedChunk,
  type ReceiptRecord,
  type ReceiptTotals,
  type SendConfirmation,
  type SendRejection,
  type StoredBatch,
} from './campaign';

export const CAMPAIGNS_COLLECTION = 'adminNotificationCampaigns';
/**
 * Chunk docs per commit. Far below the 500 write limit, because a commit is also
 * limited in size (10 MiB) and a chunk doc can be a few hundred KB.
 */
export const CHUNKS_PER_COMMIT = 20;

export interface CampaignDoc {
  status: 'draft';
  audience: Audience;
  title: string;
  body: string;
  /** Admin email from the JWT. */
  createdBy: string | null;
  createdAt: Date;
  expiresAt: Date;
  sendStartedAt: null;
  completedAt: null;
  confirmToken: string;
  counts: CampaignCounts;
  progress: CampaignProgress;
  batchCount: number;
  excludedChunkCount: number;
}

type ChunkCollection = 'batches' | 'excluded';

/** An entry of `statusHistory` in the campaign doc, written from the send on. */
interface StatusChange {
  status: CampaignStatus;
  at: unknown;
  by: string | null;
}

export type StartSendResult =
  | { ok: true; campaign: DocumentData }
  | { ok: false; code: 'NOT_FOUND' | SendRejection };

export interface BatchState {
  index: number;
  status: BatchStatus;
  claimedAt?: unknown;
}

const campaigns = () => firestore.collection(CAMPAIGNS_COLLECTION);
const batchRef = (id: string, index: number) => campaigns().doc(id).collection('batches').doc(chunkId(index));

/** The campaign and one of its batches, read in a transaction. Throws if either is missing. */
async function readForOutcome(transaction: Transaction, id: string, index: number) {
  const campaign = (await transaction.get(campaigns().doc(id))).data();
  const batch = (await transaction.get(batchRef(id, index))).data() as StoredBatch | undefined;
  if (!campaign || !batch) throw new Error('Campaign or batch is missing');
  return { campaign, batch };
}

/**
 * Replaces one batch, as a whole doc (a uid is never used as a field path), and
 * moves the campaign progress by the change of its results. The campaign becomes
 * `sent` once no user is pending, which is when no batch is pending or claimed.
 * `current` must have been read in this transaction.
 */
function writeOutcome(
  transaction: Transaction,
  id: string,
  current: { campaign: DocumentData; batch: StoredBatch },
  after: StoredBatch,
  now: Date,
  by: string | null
): void {
  const { campaign, batch } = current;
  const progress = moveProgress(campaign.progress, batch, after);
  const completed = campaign.status === 'sending' && progress.pending === 0;
  const history: StatusChange[] = campaign.statusHistory ?? [];

  transaction.set(batchRef(id, after.index), after);
  transaction.update(campaigns().doc(id), {
    progress,
    ...(completed && {
      status: 'sent',
      completedAt: now,
      statusHistory: [...history, { status: 'sent', at: now, by }],
    }),
  });
}

class CampaignModel {
  static newId(): string {
    return campaigns().doc().id;
  }

  /**
   * Writes the chunks first and the campaign doc last. A campaign exists, and
   * can be sent, only through that doc, so a failure part way leaves nothing
   * sendable (only unreachable chunk docs).
   */
  static async createDraft(
    id: string,
    campaign: CampaignDoc,
    batches: readonly DraftBatch[],
    excluded: readonly ExcludedChunk[]
  ): Promise<void> {
    const ref = campaigns().doc(id);
    const writes: { collection: ChunkCollection; data: DraftBatch | ExcludedChunk }[] = [
      ...batches.map((data) => ({ collection: 'batches' as const, data })),
      ...excluded.map((data) => ({ collection: 'excluded' as const, data })),
    ];

    for (let i = 0; i < writes.length; i += CHUNKS_PER_COMMIT) {
      const commit = firestore.batch();
      for (const { collection, data } of writes.slice(i, i + CHUNKS_PER_COMMIT)) {
        commit.create(ref.collection(collection).doc(chunkId(data.index)), data);
      }
      await commit.commit();
    }

    await ref.create(campaign);
  }

  static async get(id: string): Promise<DocumentData | null> {
    const snapshot = await campaigns().doc(id).get();
    return snapshot.data() ?? null;
  }

  /** Throws if the chunk is missing: a list is never answered partially. */
  static async getChunk(id: string, collection: ChunkCollection, index: number): Promise<DocumentData> {
    const snapshot = await campaigns().doc(id).collection(collection).doc(chunkId(index)).get();
    const data = snapshot.data();
    if (!data) throw new Error(`Campaign ${id} is missing ${collection} chunk ${index}`);
    return data;
  }

  /**
   * Moves a draft to `sending`, or straight to `sent` if it has nothing to send,
   * if the confirmation matches. One transaction, so only one call can succeed.
   * A rejected call writes nothing.
   */
  static async startSend(
    id: string,
    confirmation: SendConfirmation,
    now: Date,
    by: string | null
  ): Promise<StartSendResult> {
    const ref = campaigns().doc(id);

    return firestore.runTransaction(async (transaction): Promise<StartSendResult> => {
      const campaign = (await transaction.get(ref)).data();
      if (!campaign) return { ok: false, code: 'NOT_FOUND' };
      const rejection = checkSend(campaign, confirmation, now);
      if (rejection) return { ok: false, code: rejection };

      const status: CampaignStatus = campaign.batchCount === 0 ? 'sent' : 'sending';
      const history: StatusChange[] = [
        { status: 'draft', at: campaign.createdAt, by: campaign.createdBy ?? null },
        { status, at: now, by },
      ];
      const changes = {
        status,
        sendStartedAt: now,
        completedAt: status === 'sent' ? now : null,
        statusHistory: history,
      };
      transaction.update(ref, changes);
      return { ok: true, campaign: { ...campaign, ...changes } };
    });
  }

  /** The state of every batch, in order, without its messages. */
  static async listBatchStates(id: string): Promise<BatchState[]> {
    const snapshot = await campaigns()
      .doc(id)
      .collection('batches')
      .select('index', 'status', 'claimedAt')
      .get();
    return snapshot.docs.map((doc) => doc.data() as BatchState);
  }

  /** `pending` -> `claimed`. Null if the batch is not pending, so only one caller gets it. */
  static async claimBatch(id: string, index: number, claimId: string, now: Date): Promise<StoredBatch | null> {
    const ref = batchRef(id, index);

    return firestore.runTransaction(async (transaction) => {
      const batch = (await transaction.get(ref)).data() as StoredBatch | undefined;
      // The same claim again (a retried call) gets its batch, so it is not lost.
      if (batch?.status === 'claimed' && batch.claimId === claimId) return batch;
      if (batch?.status !== 'pending') return null;

      const claimed: StoredBatch = { ...batch, status: 'claimed', claimId, claimedAt: now };
      transaction.set(ref, claimed);
      return claimed;
    });
  }

  /**
   * `claimed` -> `pending`. Only for a batch for which Expo was NOT called. A
   * batch no longer held by this claim is left as it is.
   */
  static async releaseBatch(id: string, index: number, claimId: string, error?: BatchError): Promise<void> {
    const ref = batchRef(id, index);

    await firestore.runTransaction(async (transaction) => {
      const batch = (await transaction.get(ref)).data() as StoredBatch | undefined;
      if (batch?.status !== 'claimed' || batch.claimId !== claimId) return;

      const released: StoredBatch = { ...batch, status: 'pending', ...(error && { error }) };
      delete released.claimId;
      delete released.claimedAt;
      transaction.set(ref, released);
    });
  }

  /**
   * Records how a claim ended. It also replaces the `unknown` given to this claim
   * as stale while its request was still running.
   */
  static async completeBatch(
    id: string,
    index: number,
    claimId: string,
    outcome: BatchOutcome,
    now: Date,
    by: string | null
  ): Promise<void> {
    await firestore.runTransaction(async (transaction) => {
      const current = await readForOutcome(transaction, id, index);
      const { batch } = current;
      if (batch.claimId !== claimId || (batch.status !== 'claimed' && batch.status !== 'unknown')) return;

      writeOutcome(transaction, id, current, { ...batch, ...outcome, completedAt: now }, now, by);
    });
  }

  /** `claimed` -> `unknown` for a claim older than STALE_CLAIM_MS. */
  static async expireClaim(id: string, index: number, now: Date, by: string | null): Promise<void> {
    await firestore.runTransaction(async (transaction) => {
      const current = await readForOutcome(transaction, id, index);
      const { batch } = current;
      if (batch.status !== 'claimed' || !isStaleClaim(batch.claimedAt, now)) return;

      const expired: StoredBatch = {
        ...batch,
        status: 'unknown',
        results: resultsFor(batch.messages, () => 'unknown'),
        completedAt: now,
      };
      writeOutcome(transaction, id, current, expired, now, by);
    });
  }

  /** Every batch doc, in order. They hold push tokens: never answer with them. */
  static async listBatches(id: string): Promise<StoredBatch[]> {
    const snapshot = await campaigns().doc(id).collection('batches').get();
    return snapshot.docs.map((doc) => doc.data() as StoredBatch).sort((a, b) => a.index - b.index);
  }

  /** Replaces the receipts of one batch; the campaign totals are saved by `saveReceiptTotals`. */
  static async saveReceipts(id: string, index: number, receipts: (ReceiptRecord | null)[]): Promise<void> {
    await batchRef(id, index).update({ receipts });
  }

  static async saveReceiptTotals(id: string, totals: ReceiptTotals, checkedAt: Date): Promise<void> {
    await campaigns().doc(id).update({ receipts: { ...totals, checkedAt } });
  }

  /**
   * Up to `limit` + 1 campaigns, newest first, after the campaign `cursor` if it
   * exists (an unknown cursor starts from the newest).
   */
  static async list(limit: number, cursor: string | null): Promise<{ id: string; data: DocumentData }[]> {
    let query = campaigns().orderBy('createdAt', 'desc');
    if (cursor !== null) {
      const after = await campaigns().doc(cursor).get();
      if (after.exists) query = query.startAfter(after);
    }
    const snapshot = await query.limit(limit + 1).get();
    return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
  }

  /** Current name and email of the users that still exist, by id. */
  static async readUserNames(ids: readonly string[]): Promise<Map<string, DocumentData>> {
    const users = new Map<string, DocumentData>();
    if (ids.length === 0) return users;

    const refs = ids.map((uid) => firestore.collection('users').doc(uid));
    for (const doc of await firestore.getAll(...refs, { fieldMask: ['name', 'email'] })) {
      const data = doc.data();
      if (data) users.set(doc.id, data);
    }
    return users;
  }
}

export default CampaignModel;
