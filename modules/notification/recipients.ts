/**
 * Server side resolution of a campaign audience: reads the users, applies the
 * rules of ./audience and reads every holder of each candidate token. It only
 * reads, and sends nothing. The user and holder reads also serve the re-check
 * before a batch is sent (./campaignSend). A failed read rejects the whole call, so a partial
 * recipient list is never returned.
 */
import { FieldPath, type DocumentData, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { firestore } from '../../config/firebase';
import {
  canonicalPushToken,
  classifyRecipient,
  pushTokenSpellings,
  resolveSharedDevices,
  type Audience,
  type Recipient,
} from './audience';
import { toCounts, type CampaignCounts, type CampaignMessage, type ExcludedEntry } from './campaign';

export const MAX_DELIVERABLE_USERS = 10_000;
export const SCAN_PAGE_SIZE = 500;
export const GET_ALL_CHUNK_SIZE = 100;
/** Firestore limit on the values of an `in` filter. */
export const MAX_IN_VALUES = 30;
export const MAX_PARALLEL_READS = 10;

/** The only user fields resolution reads. */
const USER_FIELDS = [
  'name',
  'email',
  'userType',
  'coachStatus',
  'coachSubscription',
  'subscription',
  'suspended',
  'expoPushToken',
];

export interface Resolution {
  recipients: Recipient[];
  /** One per device. */
  messages: CampaignMessage[];
  excluded: ExcludedEntry[];
  counts: CampaignCounts;
  /** Stored name and email of every user listed above. */
  users: ReadonlyMap<string, DocumentData>;
}

export type ResolveResult =
  | { ok: true; value: Resolution }
  | { ok: false; code: 'UNKNOWN_USERS'; unknownUserIds: string[] }
  | { ok: false; code: 'TOO_MANY_RECIPIENTS' };

interface StoredUser {
  uid: string;
  data: DocumentData;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

/** `read` over all items, MAX_PARALLEL_READS at a time, results in order. */
async function inParallelGroups<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (const group of chunks(items, MAX_PARALLEL_READS)) {
    results.push(...(await Promise.all(group.map(read))));
  }
  return results;
}

/** The users with these ids, in the order given, and the ids without a user doc. */
export async function readPickedUsers(ids: readonly string[]) {
  const users = firestore.collection('users');
  const docs = (
    await inParallelGroups(chunks(ids, GET_ALL_CHUNK_SIZE), (chunk) =>
      firestore.getAll(...chunk.map((id) => users.doc(id)), { fieldMask: USER_FIELDS })
    )
  ).flat();

  const found: StoredUser[] = [];
  const unknownUserIds: string[] = [];
  docs.forEach((doc, index) => {
    const data = doc.data();
    if (data) found.push({ uid: doc.id, data });
    else unknownUserIds.push(ids[index]);
  });
  return { found, unknownUserIds };
}

/**
 * Pages of every user a group audience can contain. Users without a token are
 * read too, because they are counted as excluded. Only `coaches` can be
 * narrowed by a query: a missing `userType` counts as athlete.
 */
async function* scanUsers(audience: Audience): AsyncGenerator<StoredUser[]> {
  const users = firestore.collection('users');
  const filtered = audience.type === 'coaches' ? users.where('userType', '==', 'coach') : users;
  const query = filtered.orderBy(FieldPath.documentId()).select(...USER_FIELDS).limit(SCAN_PAGE_SIZE);
  let cursor: QueryDocumentSnapshot | null = null;

  while (true) {
    const snapshot: FirebaseFirestore.QuerySnapshot = await (cursor ? query.startAfter(cursor) : query).get();
    yield snapshot.docs.map((doc) => ({ uid: doc.id, data: doc.data() }));
    if (snapshot.docs.length < SCAN_PAGE_SIZE) return;
    cursor = snapshot.docs[snapshot.docs.length - 1];
  }
}

/**
 * Token to the ids of ALL users holding it. Queried by token over the whole
 * collection, so unselected, suspended and inactive holders are included.
 */
export async function readTokenHolders(tokens: readonly string[]): Promise<Map<string, string[]>> {
  const holders = new Map<string, string[]>();
  // Every spelling a token may be stored under is queried; keys are canonical.
  const spellings = [...new Set(tokens.flatMap(pushTokenSpellings))];
  const snapshots = await inParallelGroups(chunks(spellings, MAX_IN_VALUES), (chunk) =>
    firestore.collection('users').where('expoPushToken', 'in', chunk).select('expoPushToken').get()
  );

  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) {
      const token = canonicalPushToken(doc.data().expoPushToken as string);
      const list = holders.get(token);
      if (!list) holders.set(token, [doc.id]);
      else if (!list.includes(doc.id)) list.push(doc.id);
    }
  }
  return holders;
}

export async function resolveRecipients(audience: Audience, now: Date): Promise<ResolveResult> {
  const candidates: Recipient[] = [];
  const excluded: ExcludedEntry[] = [];
  const users = new Map<string, DocumentData>();

  const classify = (page: readonly StoredUser[]) => {
    for (const { uid, data } of page) {
      const result = classifyRecipient(uid, data, audience, now);
      if (result.outcome === 'not_in_audience') continue;

      users.set(uid, { name: data.name, email: data.email });
      if (result.outcome === 'eligible') candidates.push({ uid, token: result.token });
      else excluded.push({ uid, reason: result.reason });
    }
  };

  if (audience.type === 'users') {
    const { found, unknownUserIds } = await readPickedUsers(audience.userIds);
    if (unknownUserIds.length > 0) return { ok: false, code: 'UNKNOWN_USERS', unknownUserIds };
    classify(found);
  } else {
    for await (const page of scanUsers(audience)) classify(page);
  }

  const holders = await readTokenHolders([...new Set(candidates.map(({ token }) => token))]);
  const devices = resolveSharedDevices(candidates, holders);

  if (devices.recipients.length > MAX_DELIVERABLE_USERS) {
    return { ok: false, code: 'TOO_MANY_RECIPIENTS' };
  }

  excluded.push(...devices.excluded);
  return {
    ok: true,
    value: {
      recipients: devices.recipients,
      messages: devices.messages,
      excluded,
      counts: toCounts(devices.recipients.length, devices.messages.length, excluded),
      users,
    },
  };
}
