import type { Request, Response } from 'express';
import Expo from 'expo-server-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminController from '../admin/controller';
import adminRoutes from '../admin/routes';
import { adminAuth } from '../../middleware/adminAuth';
import { confirmToken, type Audience } from './audience';
import CampaignController from './campaignController';
import { resolveRecipients } from './recipients';

// No Firebase in this test: an in-memory Firestore. It enforces the limits that
// matter here (30 values in `in`, 500 writes and 10 MiB per commit, 1 MiB per
// doc, create only if missing) and records every read and write.
const fake = vi.hoisted(() => {
  type Doc = Record<string, unknown>;
  interface Ref {
    id: string;
    path: string;
    get: () => Promise<Snapshot>;
    create: (data: Doc) => Promise<void>;
    collection: (name: string) => Collection;
  }
  interface Snapshot {
    id: string;
    ref: Ref;
    exists: boolean;
    data: () => Doc | undefined;
  }
  interface Spec {
    collection: string;
    where?: { field: string; op: string; value: unknown };
    ordered?: boolean;
    fields?: string[];
    limit?: number;
    after?: string;
  }
  interface Query {
    where: (field: string, op: string, value: unknown) => Query;
    orderBy: (field: unknown) => Query;
    select: (...fields: string[]) => Query;
    limit: (limit: number) => Query;
    startAfter: (snapshot: Snapshot) => Query;
    get: () => Promise<{ docs: Snapshot[] }>;
  }
  interface Collection extends Query {
    doc: (id?: string) => Ref;
  }

  const docs = new Map<string, Doc>();
  const log = {
    queries: [] as Spec[],
    getAlls: [] as { size: number; fields: string[] }[],
    writes: [] as string[],
    commits: [] as number[],
    running: 0,
    maxRunning: 0,
  };
  const hooks: { query?: (spec: Spec) => void; commit?: (index: number) => void } = {};
  let generated = 0;

  const pick = (data: Doc, fields?: string[]) =>
    fields ? Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]])) : data;

  const snapshot = (path: string, fields?: string[]): Snapshot => {
    const stored = docs.get(path);
    const copy = stored && structuredClone(pick(stored, fields));
    return {
      id: path.slice(path.lastIndexOf('/') + 1),
      ref: ref(path),
      exists: stored !== undefined,
      data: () => copy,
    };
  };

  const write = (path: string, data: Doc) => {
    if (docs.has(path)) throw new Error(`Already exists: ${path}`);
    if (Buffer.byteLength(JSON.stringify(data)) > 1_048_576) throw new Error('Doc too large');
    docs.set(path, { ...data });
    log.writes.push(path);
  };

  const ref = (path: string): Ref => ({
    id: path.slice(path.lastIndexOf('/') + 1),
    path,
    get: async () => snapshot(path),
    create: async (data) => write(path, data),
    collection: (name) => collection(`${path}/${name}`),
  });

  const run = (spec: Spec) => {
    const { where, fields, limit = Infinity, after } = spec;
    log.queries.push(spec);
    hooks.query?.(spec);
    if (where?.op === 'in') {
      const values = where.value as unknown[];
      if (values.length < 1 || values.length > 30) throw new Error('Invalid `in` filter');
    }
    const prefix = `${spec.collection}/`;
    const wanted = where?.op === 'in' ? new Set(where.value as unknown[]) : undefined;
    const found = [...docs.keys()]
      .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
      .filter((path) => {
        if (!where) return true;
        const value = docs.get(path)?.[where.field];
        if (where.op === '==') return value === where.value;
        if (wanted) return wanted.has(value);
        throw new Error(`Unsupported operator ${where.op}`);
      })
      .sort()
      .filter((path) => after === undefined || path > after)
      .slice(0, limit)
      .map((path) => snapshot(path, fields));
    return { docs: found };
  };

  const query = (spec: Spec): Query => ({
    where: (field, op, value) => query({ ...spec, where: { field, op, value } }),
    orderBy: () => query({ ...spec, ordered: true }),
    select: (...fields) => query({ ...spec, fields }),
    limit: (limit) => query({ ...spec, limit }),
    startAfter: (after) => {
      if (!spec.ordered) throw new Error('Cursor without orderBy');
      return query({ ...spec, after: after.ref.path });
    },
    get: async () => {
      log.running++;
      log.maxRunning = Math.max(log.maxRunning, log.running);
      try {
        await Promise.resolve();
        return run(spec);
      } finally {
        log.running--;
      }
    },
  });

  const collection = (name: string): Collection => ({
    ...query({ collection: name }),
    doc: (id) => ref(`${name}/${id ?? `generated${++generated}`}`),
  });

  const firestore = {
    collection,
    getAll: async (...args: unknown[]) => {
      const { fieldMask } = args[args.length - 1] as { fieldMask: string[] };
      const refs = args.slice(0, -1) as Ref[];
      log.getAlls.push({ size: refs.length, fields: fieldMask });
      return refs.map((r) => snapshot(r.path, fieldMask));
    },
    batch: () => {
      const writes: { path: string; data: Doc }[] = [];
      return {
        create: (target: Ref, data: Doc) => writes.push({ path: target.path, data }),
        commit: async () => {
          hooks.commit?.(log.commits.length);
          if (writes.length > 500) throw new Error('Too many writes');
          if (Buffer.byteLength(JSON.stringify(writes)) > 10 * 1_048_576) throw new Error('Commit too large');
          writes.forEach(({ path, data }) => write(path, data));
          log.commits.push(writes.length);
        },
      };
    },
  };

  const reset = () => {
    docs.clear();
    Object.assign(log, { queries: [], getAlls: [], writes: [], commits: [], running: 0, maxRunning: 0 });
    delete hooks.query;
    delete hooks.commit;
    generated = 0;
  };

  return { docs, log, hooks, firestore, reset };
});

vi.mock('../../config/firebase', () => ({ firestore: fake.firestore, auth: {}, admin: {} }));

const NOW = new Date('2026-12-01T10:00:00.000Z');
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2026-01-01T00:00:00.000Z';
const CAMPAIGNS = 'adminNotificationCampaigns';

const token = (name: string) => `ExponentPushToken[${name}]`;
const proSubscription = { status: 'active', entitlements: ['athlete_pro'], expiresAt: FUTURE };

function addUser(uid: string, fields: Record<string, unknown> = {}) {
  fake.docs.set(`users/${uid}`, { name: `Name ${uid}`, email: `${uid}@example.com`, ...fields });
}

const addWithToken = (uid: string, fields: Record<string, unknown> = {}) =>
  addUser(uid, { expoPushToken: token(uid), ...fields });

/** One user of each kind. */
function seedTeam() {
  addWithToken('free');
  addWithToken('pro', { userType: 'athlete', subscription: proSubscription });
  addWithToken('coach', { userType: 'coach', coachStatus: 'active' });
  addWithToken('lapsed', { userType: 'coach', coachStatus: 'active', coachSubscription: { expiresAt: PAST } });
  addWithToken('banned', { suspended: true });
  addUser('silent');
  addUser('broken', { expoPushToken: 'not-a-token' });
}

async function resolve(audience: Audience) {
  const result = await resolveRecipients(audience, NOW);
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

const uidsOf = (entries: readonly { uid: string }[]) => entries.map((e) => e.uid);
const reasons = (excluded: readonly { uid: string; reason: string }[]) =>
  Object.fromEntries(excluded.map((e) => [e.uid, e.reason]));

interface Result {
  status?: number;
  body?: any; // Response bodies differ per route and are asserted field by field.
}

async function call(
  handler: (req: never, res: Response) => Promise<void>,
  request: Partial<{ body: unknown; params: unknown; query: unknown }>
): Promise<Result> {
  const result: Result = {};
  const res = {
    status(code: number) {
      result.status = code;
      return this;
    },
    json(payload: unknown) {
      result.body = JSON.parse(JSON.stringify(payload));
      return this;
    },
  };
  const req = { body: undefined, params: {}, query: {}, admin: { role: 'admin', email: 'admin@example.com' }, ...request };
  await handler(req as unknown as Request as never, res as unknown as Response);
  return result;
}

const message = { title: ' Title ', body: ' Body ' };
const create = (audience: unknown, extra: Record<string, unknown> = {}) =>
  call(CampaignController.create, { body: { ...message, audience, ...extra } });
const getCampaign = (id: string) => call(CampaignController.get, { params: { id } });
const listRecipients = (id: string, query: Record<string, unknown> = {}) =>
  call(CampaignController.listRecipients, { params: { id }, query });
const campaignWrites = () => fake.log.writes.filter((path) => path.startsWith(`${CAMPAIGNS}/`));

let send: ReturnType<typeof vi.spyOn>;
let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fake.reset();
  send = vi.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  // Nothing in this file may send a push.
  expect(send).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('resolveRecipients: audiences', () => {
  it.each<[Exclude<Audience['type'], 'users'>, string[], Record<string, string>]>([
    [
      'everyone',
      ['coach', 'free', 'lapsed', 'pro'],
      { banned: 'suspended', broken: 'invalid_token', silent: 'no_token' },
    ],
    ['athletes', ['free', 'pro'], { banned: 'suspended', broken: 'invalid_token', silent: 'no_token' }],
    ['free', ['free'], { banned: 'suspended', broken: 'invalid_token', silent: 'no_token' }],
    ['athlete_pro', ['pro'], {}],
    ['coaches', ['coach'], { lapsed: 'coach_inactive' }],
  ])('%s selects and counts exactly its users, tokenless ones included', async (type, included, excluded) => {
    seedTeam();
    const result = await resolve({ type });

    expect(uidsOf(result.recipients)).toEqual(included);
    expect(reasons(result.excluded)).toEqual(excluded);
    expect(result.counts.deliverable).toBe(included.length);
    expect(result.counts.matched).toBe(included.length + Object.keys(excluded).length);
    expect(fake.log.writes).toEqual([]);
  });

  it('reads only the user fields it needs', async () => {
    seedTeam();
    await resolve({ type: 'everyone' });

    expect(fake.log.queries[0].fields).toEqual([
      'name',
      'email',
      'userType',
      'coachStatus',
      'coachSubscription',
      'subscription',
      'suspended',
      'expoPushToken',
    ]);
    expect(fake.log.queries[1].fields).toEqual(['expoPushToken']);
  });

  it('takes exactly the picked users, in the order picked', async () => {
    seedTeam();
    const result = await resolve({ type: 'users', userIds: ['pro', 'silent', 'coach', 'banned'] });

    expect(uidsOf(result.recipients)).toEqual(['pro', 'coach']);
    expect(reasons(result.excluded)).toEqual({ silent: 'no_token', banned: 'suspended' });
    expect(result.counts.matched).toBe(4);
  });

  it('rejects the whole request for unknown picked ids, naming them', async () => {
    seedTeam();
    const result = await resolveRecipients({ type: 'users', userIds: ['pro', 'ghost', 'free', 'gone'] }, NOW);

    expect(result).toEqual({ ok: false, code: 'UNKNOWN_USERS', unknownUserIds: ['ghost', 'gone'] });
    expect(fake.log.queries).toEqual([]);
  });

  it('reads picked users in chunks of 100', async () => {
    const userIds = Array.from({ length: 500 }, (_, i) => `u${i}`);
    userIds.forEach((uid) => addWithToken(uid));

    expect(uidsOf((await resolve({ type: 'users', userIds })).recipients)).toEqual(userIds);
    expect(fake.log.getAlls.map((g) => g.size)).toEqual([100, 100, 100, 100, 100]);
  });
});

describe('resolveRecipients: shared devices', () => {
  const shared = token('shared');

  it('treats the other prefix of a token as the same device', async () => {
    addWithToken('picked', { expoPushToken: shared });
    addUser('other', { expoPushToken: shared.replace('ExponentPushToken', 'ExpoPushToken') });

    const result = await resolve({ type: 'users', userIds: ['picked'] });

    expect(result.recipients).toEqual([]);
    expect(result.excluded).toEqual([{ uid: 'picked', reason: 'shared_device' }]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['an unselected user', {}],
    ['a suspended user', { suspended: true }],
    ['an inactive coach', { userType: 'coach', coachStatus: 'suspended' }],
  ])('excludes a token also held by %s', async (_name, other) => {
    addWithToken('picked', { expoPushToken: shared });
    addUser('other', { expoPushToken: shared, ...other });

    const result = await resolve({ type: 'users', userIds: ['picked'] });

    expect(result.recipients).toEqual([]);
    expect(result.excluded).toEqual([{ uid: 'picked', reason: 'shared_device' }]);
    expect(result.counts).toMatchObject({ matched: 1, deliverable: 0, devices: 0 });
  });

  it('finds a holder outside the query that selected the audience', async () => {
    addWithToken('coach', { userType: 'coach', coachStatus: 'active', expoPushToken: shared });
    addUser('athlete', { expoPushToken: shared });

    const result = await resolve({ type: 'coaches' });

    expect(result.recipients).toEqual([]);
    expect(reasons(result.excluded)).toEqual({ coach: 'shared_device' });
  });

  it('sends one message to a device whose holders are all selected', async () => {
    addWithToken('a', { expoPushToken: shared });
    addWithToken('b', { expoPushToken: shared });
    addWithToken('c');

    const result = await resolve({ type: 'everyone' });

    expect(result.messages).toEqual([
      { token: shared, uids: ['a', 'b'] },
      { token: token('c'), uids: ['c'] },
    ]);
    expect(result.counts).toMatchObject({ deliverable: 3, devices: 2 });
  });
});

describe('resolveRecipients: scale and failures', () => {
  const seed = (count: number) => {
    for (let i = 0; i < count; i++) addWithToken(`u${String(i).padStart(5, '0')}`);
  };

  it('pages through all users and looks tokens up 30 at a time, 10 in parallel', async () => {
    seed(1201);
    const result = await resolve({ type: 'everyone' });

    expect(new Set(uidsOf(result.recipients)).size).toBe(1201);
    const scans = fake.log.queries.filter((q) => !q.where);
    expect(scans.map((q) => q.after)).toEqual([undefined, 'users/u00499', 'users/u00999']);
    const lookups = fake.log.queries.filter((q) => q.where?.op === 'in');
    // Two spellings per token: 2402 values, 30 at a time.
    expect(lookups).toHaveLength(81);
    expect(lookups.every((q) => q.limit === undefined)).toBe(true);
    expect(fake.log.maxRunning).toBe(10);
  });

  it('ends after an empty page when the last page is full', async () => {
    seed(500);
    expect((await resolve({ type: 'everyone' })).recipients).toHaveLength(500);
    expect(fake.log.queries.filter((q) => !q.where)).toHaveLength(2);
  });

  it('allows 10,000 deliverable users and rejects one more', async () => {
    seed(10_000);
    addUser('silent');
    expect((await resolve({ type: 'everyone' })).counts).toMatchObject({ matched: 10_001, deliverable: 10_000 });

    addWithToken('extra');
    expect(await resolveRecipients({ type: 'everyone' }, NOW)).toEqual({ ok: false, code: 'TOO_MANY_RECIPIENTS' });
    // The in-memory queries are slow at this size.
  }, 30_000);

  it.each<[string, (spec: { where?: { value: unknown }; after?: string }) => boolean]>([
    ['a later page of users', (spec) => spec.after !== undefined],
    ['one token lookup', (spec) => (spec.where?.value as string[] | undefined)?.includes(token('u00330')) === true],
  ])('fails as a whole when %s cannot be read', async (_name, fails) => {
    seed(600);
    fake.hooks.query = (spec) => {
      if (fails(spec)) throw new Error('unavailable');
    };

    await expect(resolveRecipients({ type: 'everyone' }, NOW)).rejects.toThrow('unavailable');
    expect(await create({ type: 'everyone' })).toEqual({
      status: 500,
      body: { success: false, message: 'Failed to create campaign' },
    });
    expect(fake.log.writes).toEqual([]);
  });
});

describe('POST /api/admin/notifications/campaigns', () => {
  it('saves a draft and answers with previews, never a token', async () => {
    seedTeam();
    const { status, body } = await create({ type: 'athletes' });

    expect(status).toBe(201);
    const expectedToken = confirmToken(
      'generated1',
      [
        { uid: 'free', token: token('free') },
        { uid: 'pro', token: token('pro') },
      ],
      'Title',
      'Body'
    );
    const counts = {
      matched: 5,
      deliverable: 2,
      devices: 2,
      excludedByReason: {
        no_token: 1,
        invalid_token: 1,
        suspended: 1,
        coach_inactive: 0,
        shared_device: 0,
        changed_since_preview: 0,
      },
    };
    expect(body).toEqual({
      success: true,
      campaign: {
        id: 'generated1',
        status: 'draft',
        audience: { type: 'athletes' },
        title: 'Title',
        body: 'Body',
        createdAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:15:00.000Z',
        confirmToken: expectedToken,
        counts,
        recipientsPreview: [
          { userId: 'free', name: 'Name free', email: 'free@example.com' },
          { userId: 'pro', name: 'Name pro', email: 'pro@example.com' },
        ],
        excludedPreview: [
          { userId: 'banned', name: 'Name banned', email: 'banned@example.com', reason: 'suspended' },
          { userId: 'broken', name: 'Name broken', email: 'broken@example.com', reason: 'invalid_token' },
          { userId: 'silent', name: 'Name silent', email: 'silent@example.com', reason: 'no_token' },
        ],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/ExponentPushToken|not-a-token/);

    expect(fake.docs.get(`${CAMPAIGNS}/generated1`)).toEqual({
      status: 'draft',
      audience: { type: 'athletes' },
      title: 'Title',
      body: 'Body',
      createdBy: 'admin@example.com',
      createdAt: NOW,
      expiresAt: new Date('2026-12-01T10:15:00.000Z'),
      sendStartedAt: null,
      completedAt: null,
      confirmToken: expectedToken,
      counts,
      progress: { total: 2, pending: 2, sent: 0, failed: 0, skipped: 0, unknown: 0 },
      batchCount: 1,
      excludedChunkCount: 1,
    });
    expect(fake.docs.get(`${CAMPAIGNS}/generated1/batches/00000`)).toEqual({
      index: 0,
      status: 'pending',
      messages: [
        { token: token('free'), uids: ['free'] },
        { token: token('pro'), uids: ['pro'] },
      ],
      results: {},
    });
    // The campaign doc, which makes the draft usable, is written last.
    expect(campaignWrites()).toEqual([
      `${CAMPAIGNS}/generated1/batches/00000`,
      `${CAMPAIGNS}/generated1/excluded/00000`,
      `${CAMPAIGNS}/generated1`,
    ]);
    // No user doc is written.
    expect(fake.log.writes).toEqual(campaignWrites());
  });

  it('splits a large draft into batches and several commits', async () => {
    for (let i = 0; i < 2501; i++) addWithToken(`u${String(i).padStart(5, '0')}`);
    const { status, body } = await create({ type: 'everyone' });

    expect(status).toBe(201);
    expect(body.campaign.recipientsPreview).toHaveLength(200);
    expect(body.campaign.excludedPreview).toEqual([]);
    expect(fake.log.commits).toEqual([20, 6]);
    expect(fake.docs.get(`${CAMPAIGNS}/generated1`)).toMatchObject({ batchCount: 26, excludedChunkCount: 0 });
    expect(campaignWrites().slice(-1)[0]).toBe(`${CAMPAIGNS}/generated1`);
  });

  it('creates a draft with nobody to send to', async () => {
    addUser('silent');
    const { status, body } = await create({ type: 'everyone' });

    expect(status).toBe(201);
    expect(body.campaign.counts).toMatchObject({ matched: 1, deliverable: 0, devices: 0 });
    expect(fake.docs.get(`${CAMPAIGNS}/generated1`)).toMatchObject({ batchCount: 0, excludedChunkCount: 1 });
  });

  it.each<[string, unknown, string]>([
    ['no body', undefined, 'INVALID_MESSAGE'],
    ['a long title', { title: 'x'.repeat(66), body: 'b', audience: { type: 'everyone' } }, 'INVALID_MESSAGE'],
    ['no message body', { title: 't', audience: { type: 'everyone' } }, 'INVALID_MESSAGE'],
    ['no audience', { title: 't', body: 'b' }, 'INVALID_AUDIENCE'],
    ['the audience all', { title: 't', body: 'b', audience: { type: 'all' } }, 'INVALID_AUDIENCE'],
    ['no picked ids', { title: 't', body: 'b', audience: { type: 'users', userIds: [] } }, 'INVALID_AUDIENCE'],
    [
      '501 picked ids',
      { title: 't', body: 'b', audience: { type: 'users', userIds: Array.from({ length: 501 }, (_, i) => `u${i}`) } },
      'INVALID_AUDIENCE',
    ],
  ])('rejects %s, reading and writing nothing', async (_name, requestBody, code) => {
    seedTeam();
    const result = await call(CampaignController.create, { body: requestBody });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ success: false, code, message: expect.any(String) });
    expect(fake.log.queries).toEqual([]);
    expect(fake.log.getAlls).toEqual([]);
    expect(fake.log.writes).toEqual([]);
  });

  it('rejects unknown users, writing nothing', async () => {
    seedTeam();
    expect(await create({ type: 'users', userIds: ['free', 'ghost'] })).toEqual({
      status: 400,
      body: { success: false, code: 'UNKNOWN_USERS', message: 'Some users do not exist', unknownUserIds: ['ghost'] },
    });
    expect(fake.log.writes).toEqual([]);
  });

  it('rejects more than 10,000 deliverable users, writing nothing', async () => {
    for (let i = 0; i <= 10_000; i++) addWithToken(`u${i}`);
    expect(await create({ type: 'everyone' })).toEqual({
      status: 400,
      body: { success: false, code: 'TOO_MANY_RECIPIENTS', message: 'The audience has too many recipients' },
    });
    expect(fake.log.writes).toEqual([]);
  }, 30_000);

  it('leaves no campaign when writing fails part way, and logs no token', async () => {
    for (let i = 0; i < 2501; i++) addWithToken(`u${String(i).padStart(5, '0')}`);
    fake.hooks.commit = (index) => {
      if (index === 1) throw Object.assign(new Error(`rejected ${token('u00001')}`), { code: 4 });
    };

    expect((await create({ type: 'everyone' })).status).toBe(500);
    expect(fake.log.writes).toHaveLength(20);
    expect(fake.docs.has(`${CAMPAIGNS}/generated1`)).toBe(false);
    expect((await getCampaign('generated1')).status).toBe(404);
    expect((await listRecipients('generated1')).status).toBe(404);
    expect(logged).toHaveBeenCalledExactlyOnceWith('createCampaign error: Error (code 4)');
  });
});

describe('GET /api/admin/notifications/campaigns/:id', () => {
  it('returns the campaign without confirmToken or tokens', async () => {
    seedTeam();
    await create({ type: 'users', userIds: ['free', 'silent'] });
    const { status, body } = await getCampaign('generated1');

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      campaign: {
        id: 'generated1',
        status: 'draft',
        audience: { type: 'users', userIds: ['free', 'silent'] },
        title: 'Title',
        body: 'Body',
        createdBy: 'admin@example.com',
        createdAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:15:00.000Z',
        sendStartedAt: null,
        completedAt: null,
        counts: expect.objectContaining({ matched: 2, deliverable: 1, devices: 1 }),
        progress: { total: 1, pending: 1, sent: 0, failed: 0, skipped: 0, unknown: 0 },
      },
    });
  });

  it.each(['missing', 'generated1/batches/00000', '__name__', ''])('answers 404 for the id %j', async (id) => {
    seedTeam();
    await create({ type: 'everyone' });

    expect(await getCampaign(id)).toEqual({
      status: 404,
      body: { success: false, message: 'Campaign not found' },
    });
  });
});

describe('GET /api/admin/notifications/campaigns/:id/recipients', () => {
  const uid = (i: number) => `u${String(i).padStart(5, '0')}`;

  async function readAll(kind: string) {
    const pages: { userId: string }[][] = [];
    let cursor: string | undefined;
    do {
      const { status, body } = await listRecipients('generated1', { kind, ...(cursor && { cursor }) });
      expect(status).toBe(200);
      expect(JSON.stringify(body)).not.toContain('ExponentPushToken');
      pages.push(body.items);
      cursor = body.nextCursor ?? undefined;
    } while (cursor);
    return pages;
  }

  it.each([
    [450, [200, 200, 50]],
    [400, [200, 200]],
    [1, [1]],
    [0, [0]],
  ])('pages %i included users in preview order', async (count, sizes) => {
    for (let i = 0; i < count; i++) addWithToken(uid(i));
    const created = await create({ type: 'everyone' });
    const pages = await readAll('included');

    expect(pages.map((p) => p.length)).toEqual(sizes);
    expect(pages.flat().map((item) => item.userId)).toEqual(Array.from({ length: count }, (_, i) => uid(i)));
    expect(pages[0].slice(0, 200)).toEqual(
      created.body.campaign.recipientsPreview.map((r: object) => ({ ...r, result: 'pending' }))
    );
  });

  it('pages excluded users across chunks', async () => {
    for (let i = 0; i < 701; i++) addUser(uid(i));
    await create({ type: 'everyone' });
    const pages = await readAll('excluded');

    expect(pages.map((p) => p.length)).toEqual([200, 200, 200, 101]);
    expect(new Set(pages.flat().map((item) => item.userId)).size).toBe(701);
    expect(pages[0][0]).toEqual({
      userId: uid(0),
      name: `Name ${uid(0)}`,
      email: `${uid(0)}@example.com`,
      reason: 'no_token',
    });
  });

  it('keeps the frozen list, with current names and recorded results', async () => {
    seedTeam();
    await create({ type: 'athletes' });
    const batch = fake.docs.get(`${CAMPAIGNS}/generated1/batches/00000`);
    fake.docs.set(`${CAMPAIGNS}/generated1/batches/00000`, { ...batch, results: { free: 'sent' } });
    fake.docs.delete('users/pro');
    addWithToken('newcomer');

    expect((await listRecipients('generated1')).body).toEqual({
      success: true,
      items: [
        { userId: 'free', name: 'Name free', email: 'free@example.com', result: 'sent' },
        { userId: 'pro', name: null, email: null, result: 'pending' },
      ],
      nextCursor: null,
    });
  });

  it.each(['nonsense', 'excluded:0:1', 'included:9:0', 'included:0:9999'])(
    'starts over for the unknown cursor %s',
    async (cursor) => {
      seedTeam();
      await create({ type: 'athletes' });

      const { body } = await listRecipients('generated1', { cursor });
      expect(body.items.map((item: { userId: string }) => item.userId)).toEqual(['free', 'pro']);
    }
  );

  it.each(['all', '', ['included', 'excluded']])('rejects the kind %j', async (kind) => {
    expect(await listRecipients('generated1', { kind })).toEqual({
      status: 400,
      body: { success: false, message: 'kind must be included or excluded' },
    });
  });

  it('answers 500, not a shorter list, when a chunk is missing', async () => {
    seedTeam();
    await create({ type: 'athletes' });
    fake.docs.delete(`${CAMPAIGNS}/generated1/batches/00000`);

    expect(await listRecipients('generated1')).toEqual({
      status: 500,
      body: { success: false, message: 'Failed to fetch campaign recipients' },
    });
  });
});

describe('GET /api/admin/users?email=', () => {
  const list = (query: Record<string, unknown>) => call(AdminController.listUsers, { query });

  it('returns the exact stored email, suspended users included, ignoring other params', async () => {
    seedTeam();
    const { status, body } = await list({
      email: '  banned@example.com ',
      search: 'x',
      plan: 'coach',
      limit: '1',
      cursor: 'free',
    });

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      total: 1,
      users: [expect.objectContaining({ uid: 'banned', email: 'banned@example.com', suspended: true })],
    });
    expect(JSON.stringify(body)).not.toContain('ExponentPushToken');
    expect(fake.log.queries).toEqual([
      expect.objectContaining({ where: { field: 'email', op: '==', value: 'banned@example.com' } }),
    ]);
    expect(fake.log.queries[0].limit).toBeUndefined();
    expect(fake.log.queries[0].fields).not.toContain('expoPushToken');
  });

  it.each(['Banned@example.com', 'banned@example', 'nobody@example.com'])('matches nothing for %s', async (email) => {
    seedTeam();
    expect(await list({ email })).toEqual({ status: 200, body: { success: true, total: 0, users: [] } });
  });

  it.each(['', '   ', ['a@example.com', 'b@example.com']])('rejects %j without reading', async (email) => {
    expect(await list({ email })).toEqual({
      status: 400,
      body: { success: false, message: 'email must be a non-empty string' },
    });
    expect(fake.log.queries).toEqual([]);
  });
});

describe('admin campaign routes', () => {
  const routes = (adminRoutes.stack as unknown as { route: { path: string; methods: object; stack: { handle: unknown }[] } }[])
    .map(({ route }) => route)
    .filter(({ path }) => path.startsWith('/notifications/campaigns') || path === '/users');

  it('all require the admin token', () => {
    expect(routes.map((r) => [Object.keys(r.methods)[0], r.path])).toEqual([
      ['get', '/users'],
      ['post', '/notifications/campaigns'],
      ['get', '/notifications/campaigns'],
      ['get', '/notifications/campaigns/:id'],
      ['get', '/notifications/campaigns/:id/recipients'],
      ['post', '/notifications/campaigns/:id/send'],
      ['post', '/notifications/campaigns/:id/continue'],
      ['post', '/notifications/campaigns/:id/receipts'],
    ]);
    for (const route of routes) expect(route.stack[0].handle).toBe(adminAuth);
  });
});
