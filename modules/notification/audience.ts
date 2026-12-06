/**
 * Pure rules of targeted admin campaigns: input parsing, who is in an audience,
 * shared devices and the confirm token. Contract: API_ENDPOINTS_SPEC.md, Admin
 * Notification Endpoints. Anything unclear or malformed fails closed.
 * No config/firebase import, so it is unit testable.
 */
import { createHash } from 'crypto';
import Expo from 'expo-server-sdk';
import type { UserData } from '../../types/user.types';

export const MAX_PICKED_USERS = 500;
export const MAX_TITLE_LENGTH = 65;
export const MAX_BODY_LENGTH = 180;
/** Firestore limit on the size of a document id. */
const MAX_DOC_ID_BYTES = 1500;

const GROUP_AUDIENCE_TYPES = ['everyone', 'free', 'athlete_pro', 'coaches', 'athletes'] as const;

export type GroupAudienceType = (typeof GROUP_AUDIENCE_TYPES)[number];

export type Audience = { type: GroupAudienceType } | { type: 'users'; userIds: string[] };

export type ExclusionReason =
  | 'no_token'
  | 'invalid_token'
  | 'suspended'
  | 'coach_inactive'
  | 'shared_device'
  | 'changed_since_preview';

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** The user doc fields the rules read. `unknown` because stored data is not validated. */
export type RecipientFields = Partial<
  Record<
    keyof Pick<
      UserData,
      'userType' | 'coachStatus' | 'coachSubscription' | 'subscription' | 'suspended' | 'expoPushToken'
    >,
    unknown
  >
>;

export type Classification =
  /** Outside the audience's role, subscription or id rules: not counted at all. */
  | { outcome: 'not_in_audience' }
  /** Fits the audience but must not be sent to: counted as excluded. */
  | {
      outcome: 'excluded';
      reason: Extract<ExclusionReason, 'no_token' | 'invalid_token' | 'suspended' | 'coach_inactive'>;
    }
  | { outcome: 'eligible'; token: string };

export interface Recipient {
  uid: string;
  token: string;
}

export interface DeviceResolution {
  /** Deliverable users, in the order given. */
  recipients: Recipient[];
  /** One per distinct token, with the users it stands for. */
  messages: { token: string; uids: string[] }[];
  excluded: { uid: string; reason: 'shared_device' }[];
}

const BRACKET_TOKEN = /^\s*Expo(?:nent)?PushToken\[([^\]\s]+)\]\s*$/i;

/**
 * One spelling per Expo push token: the prefixes `ExpoPushToken[` and
 * `ExponentPushToken[` (any case) name the same token, so both become
 * `ExponentPushToken[id]`. The id is kept as it is (Expo ids may be case
 * sensitive and the result is also what is sent to). Anything else is returned
 * unchanged. Use it wherever tokens are stored or compared.
 */
export function canonicalPushToken<T>(token: T): T | string {
  if (typeof token !== 'string') return token;
  const match = BRACKET_TOKEN.exec(token);
  return match ? `ExponentPushToken[${match[1]}]` : token;
}

/** Every spelling a token may be stored under, for queries by token. */
export function pushTokenSpellings(token: string): string[] {
  const canonical = canonicalPushToken(token);
  const match = BRACKET_TOKEN.exec(canonical);
  if (!match) return [token];
  return [...new Set([token, canonical, `ExpoPushToken[${match[1]}]`])];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isGroupAudienceType(value: unknown): value is GroupAudienceType {
  return GROUP_AUDIENCE_TYPES.some((type) => type === value);
}

/** Whether the string can be used as one Firestore document id, unchanged. */
function isSafeDocId(id: string): boolean {
  const bytes = Buffer.from(id, 'utf8');
  return (
    !id.includes('/') &&
    id !== '.' &&
    id !== '..' &&
    !/^__.*__$/.test(id) &&
    bytes.length <= MAX_DOC_ID_BYTES &&
    // A lone surrogate does not survive UTF-8.
    bytes.toString('utf8') === id
  );
}

export function parseAudience(input: unknown): ParseResult<Audience> {
  const fail = (error: string): ParseResult<Audience> => ({ ok: false, error });

  if (!isPlainObject(input)) return fail('audience must be an object');

  const { type } = input;
  if (type !== 'users' && !isGroupAudienceType(type)) {
    return fail(`audience.type must be one of: ${[...GROUP_AUDIENCE_TYPES, 'users'].join(', ')}`);
  }

  const allowedKeys = type === 'users' ? ['type', 'userIds'] : ['type'];
  if (Object.keys(input).some((key) => !allowedKeys.includes(key))) {
    return fail(`audience of type ${type} allows only: ${allowedKeys.join(', ')}`);
  }

  if (type !== 'users') return { ok: true, value: { type } };

  const { userIds } = input;
  if (!Array.isArray(userIds) || userIds.length < 1 || userIds.length > MAX_PICKED_USERS) {
    return fail(`audience.userIds must be an array of 1 to ${MAX_PICKED_USERS} user ids`);
  }

  const ids = new Set<string>();
  // for...of also visits the holes of a sparse array.
  for (const id of userIds as unknown[]) {
    if (typeof id !== 'string' || id.trim() === '' || !isSafeDocId(id)) {
      return fail('audience.userIds must contain only valid user ids');
    }
    if (ids.has(id)) return fail('audience.userIds must not contain duplicates');
    ids.add(id);
  }

  return { ok: true, value: { type, userIds: [...ids] } };
}

/** Lengths are UTF-16 code units (`String.length`), after trimming. */
export function parseMessage(title: unknown, body: unknown): ParseResult<{ title: string; body: string }> {
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';
  if (!trimmedTitle || trimmedTitle.length > MAX_TITLE_LENGTH) {
    return { ok: false, error: `title must be 1 to ${MAX_TITLE_LENGTH} characters` };
  }

  const trimmedBody = typeof body === 'string' ? body.trim() : '';
  if (!trimmedBody || trimmedBody.length > MAX_BODY_LENGTH) {
    return { ok: false, error: `body must be 1 to ${MAX_BODY_LENGTH} characters` };
  }

  return { ok: true, value: { title: trimmedTitle, body: trimmedBody } };
}

/** Only a missing, null or false flag counts as not suspended. */
function isSuspended(user: RecipientFields): boolean {
  const { suspended } = user;
  return suspended !== undefined && suspended !== null && suspended !== false;
}

/** For a user with `userType` coach. A missing expiry is allowed, an unreadable one is not. */
function isActiveCoach(user: RecipientFields, now: Date): boolean {
  if (user.coachStatus !== 'active') return false;

  const { coachSubscription } = user;
  if (coachSubscription === undefined || coachSubscription === null) return true;
  if (typeof coachSubscription !== 'object' || Array.isArray(coachSubscription)) return false;

  const { expiresAt } = coachSubscription as { expiresAt?: unknown };
  if (expiresAt === undefined || expiresAt === null) return true;
  // NaN (unparseable expiry or `now`) compares false.
  return typeof expiresAt === 'string' && new Date(expiresAt).getTime() > now.getTime();
}

/**
 * `active` counts as active whatever its expiry. `cancelled` and `grace_period`
 * stay active until `expiresAt`; every other status is inactive. `unknown` is a
 * stored subscription that cannot be read: neither free nor Pro.
 */
function subscriptionState(
  user: RecipientFields,
  now: Date
): 'inactive' | 'athlete_pro' | 'other_active' | 'unknown' {
  const { subscription } = user;
  if (subscription === undefined || subscription === null) return 'inactive';
  if (typeof subscription !== 'object' || Array.isArray(subscription)) return 'unknown';

  const { status, entitlements, expiresAt } = subscription as {
    status?: unknown;
    entitlements?: unknown;
    expiresAt?: unknown;
  };
  if (typeof status !== 'string') return 'unknown';
  if (status === 'cancelled' || status === 'grace_period') {
    const remaining = typeof expiresAt === 'string' ? new Date(expiresAt).getTime() - now.getTime() : NaN;
    // NaN: the expiry (or `now`) cannot be read.
    if (Number.isNaN(remaining)) return 'unknown';
    if (remaining <= 0) return 'inactive';
  } else if (status !== 'active') {
    return 'inactive';
  }
  return Array.isArray(entitlements) && entitlements.includes('athlete_pro') ? 'athlete_pro' : 'other_active';
}

/** Role, subscription and id rules only. Suspension and coach activity come after. */
function matchesAudience(uid: string, user: RecipientFields, audience: Audience, now: Date): boolean {
  const isAthlete = user.userType !== 'coach';

  switch (audience.type) {
    case 'everyone':
      return true;
    case 'athletes':
      return isAthlete;
    case 'free':
      return isAthlete && subscriptionState(user, now) === 'inactive';
    case 'athlete_pro':
      return isAthlete && subscriptionState(user, now) === 'athlete_pro';
    case 'coaches':
      return !isAthlete;
    case 'users':
      return audience.userIds.includes(uid);
    default:
      // A stored audience of a type this code does not know selects nobody.
      return false;
  }
}

/** Whether one user (an existing doc) is to be sent to. Shared devices are resolved afterwards. */
export function classifyRecipient(
  uid: string,
  user: RecipientFields,
  audience: Audience,
  now: Date
): Classification {
  if (!matchesAudience(uid, user, audience, now)) return { outcome: 'not_in_audience' };
  if (isSuspended(user)) return { outcome: 'excluded', reason: 'suspended' };
  if (audience.type === 'coaches' && !isActiveCoach(user, now)) {
    return { outcome: 'excluded', reason: 'coach_inactive' };
  }

  const token = canonicalPushToken(user.expoPushToken);
  if (token === undefined || token === null || token === '') {
    return { outcome: 'excluded', reason: 'no_token' };
  }
  if (typeof token !== 'string' || !Expo.isExpoPushToken(token)) {
    return { outcome: 'excluded', reason: 'invalid_token' };
  }
  return { outcome: 'eligible', token };
}

/**
 * A token is used only if every user holding it is a candidate with that token.
 * So a holder who is unselected, suspended or otherwise excluded blocks it.
 *
 * @param candidates the selected users classified as eligible, each uid once
 * @param holdersByToken token to the uids of ALL users holding it, candidates included.
 *   A token that is absent, or whose list lacks the candidate, is not used.
 */
export function resolveSharedDevices(
  candidates: readonly Recipient[],
  holdersByToken: ReadonlyMap<string, readonly string[]>
): DeviceResolution {
  const tokenByUid = new Map<string, string>();
  for (const { uid, token } of candidates) {
    if (tokenByUid.has(uid)) throw new Error('resolveSharedDevices: a candidate uid is listed twice');
    tokenByUid.set(uid, token);
  }

  const result: DeviceResolution = { recipients: [], messages: [], excluded: [] };
  const messageByToken = new Map<string, DeviceResolution['messages'][number]>();

  for (const { uid, token } of candidates) {
    const holders = holdersByToken.get(token);
    const usable =
      holders !== undefined &&
      holders.includes(uid) &&
      holders.every((holder) => tokenByUid.get(holder) === token);

    if (!usable) {
      result.excluded.push({ uid, reason: 'shared_device' });
      continue;
    }

    result.recipients.push({ uid, token });
    const message = messageByToken.get(token);
    if (message) {
      message.uids.push(uid);
    } else {
      const created = { token, uids: [uid] };
      messageByToken.set(token, created);
      result.messages.push(created);
    }
  }

  return result;
}

function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** sha256 (hex) of what a send must match. JSON keeps the field boundaries unambiguous. */
export function confirmToken(
  campaignId: string,
  recipients: readonly Recipient[],
  title: string,
  body: string
): string {
  const pairs = recipients
    .map(({ uid, token }): [string, string] => [uid, token])
    .sort((a, b) => compareStrings(a[0], b[0]) || compareStrings(a[1], b[1]));

  return createHash('sha256')
    .update(JSON.stringify([campaignId, pairs, title, body]), 'utf8')
    .digest('hex');
}
