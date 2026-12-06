import type { Request, Response } from 'express';
import Expo, { type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk';
import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CampaignController from './campaignController';
import CampaignModel from './campaignModel';
import { sendSettings } from './campaignSend';

// No Firebase and no Expo in this test. The in-memory Firestore stores dates as
// Timestamps and runs transactions optimistically: reads are versioned, writes
// are applied only if nothing read has changed, else the callback runs again.
const fake = vi.hoisted(() => {
  type Doc = Record<string, any>; // Stored docs are asserted field by field.
  interface Ref {
    id: string;
    path: string;
    get: () => Promise<Snapshot>;
    create: (data: Doc) => Promise<void>;
    collection: (name: string) => unknown;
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
    fields?: string[];
    limit?: number;
    after?: string;
  }

  const docs = new Map<string, Doc>();
  const versions = new Map<string, number>();
  const stats = { conflicts: 0 };
  const hooks: {
    getAll?: (paths: string[]) => void;
    query?: (spec: Spec) => void;
    commit?: (writes: { path: string; data: Doc }[]) => void;
  } = {};
  let generated = 0;
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  // Set by the mock factory: the real classes cannot be imported in this block.
  const types: { Timestamp?: any; FieldValue?: any } = {};

  const store = (value: any): any => {
    if (value instanceof Date) return types.Timestamp.fromDate(value);
    if (value instanceof types.Timestamp) return value;
    if (Array.isArray(value)) return value.map(store);
    if (value === undefined) throw new Error('Firestore rejects undefined');
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, store(v)]));
    }
    return value;
  };

  const put = (path: string, data: Doc) => {
    docs.set(path, data);
    versions.set(path, (versions.get(path) ?? 0) + 1);
  };
  const set = (path: string, data: Doc) => put(path, store(data));
  const update = (path: string, data: Doc) => {
    const current = docs.get(path);
    if (!current) throw new Error('No document to update');
    const next = { ...current };
    for (const [key, value] of Object.entries(data)) {
      if (key.includes('.')) throw new Error('Field paths are not expected');
      // The only sentinel the code under test uses is FieldValue.delete().
      if (value instanceof types.FieldValue) delete next[key];
      else next[key] = store(value);
    }
    put(path, next);
  };

  const snapshot = (path: string, fields?: string[]): Snapshot => {
    const stored = docs.get(path);
    const picked =
      stored && fields ? Object.fromEntries(fields.filter((f) => f in stored).map((f) => [f, stored[f]])) : stored;
    const copy = picked && store(picked);
    return {
      id: path.slice(path.lastIndexOf('/') + 1),
      ref: ref(path),
      exists: stored !== undefined,
      data: () => copy,
    };
  };

  const ref = (path: string): Ref => ({
    id: path.slice(path.lastIndexOf('/') + 1),
    path,
    get: async () => {
      await tick();
      return snapshot(path);
    },
    create: async (data) => {
      if (docs.has(path)) throw new Error('Already exists');
      set(path, data);
    },
    collection: (name) => collection(`${path}/${name}`),
  });

  const query = (spec: Spec): any => ({
    where: (field: string, op: string, value: unknown) => query({ ...spec, where: { field, op, value } }),
    orderBy: () => query(spec),
    select: (...fields: string[]) => query({ ...spec, fields }),
    limit: (limit: number) => query({ ...spec, limit }),
    startAfter: (after: Snapshot) => query({ ...spec, after: after.ref.path }),
    get: async () => {
      await tick();
      hooks.query?.(spec);
      const { where, fields, limit = Infinity, after = '' } = spec;
      const prefix = `${spec.collection}/`;
      return {
        docs: [...docs.keys()]
          .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
          .filter((path) => {
            if (!where) return true;
            const value = docs.get(path)?.[where.field];
            return where.op === 'in' ? (where.value as unknown[]).includes(value) : value === where.value;
          })
          .sort()
          .filter((path) => path > after)
          .slice(0, limit)
          .map((path) => snapshot(path, fields)),
      };
    },
  });

  const collection = (name: string) => ({
    ...query({ collection: name }),
    doc: (id?: string) => ref(`${name}/${id ?? `generated${++generated}`}`),
  });

  const firestore = {
    collection,
    getAll: async (...args: unknown[]) => {
      const { fieldMask } = args[args.length - 1] as { fieldMask: string[] };
      const refs = args.slice(0, -1) as Ref[];
      await tick();
      hooks.getAll?.(refs.map((r) => r.path));
      return refs.map((r) => snapshot(r.path, fieldMask));
    },
    batch: () => {
      const writes: { path: string; data: Doc }[] = [];
      return {
        create: (target: Ref, data: Doc) => writes.push({ path: target.path, data }),
        commit: async () => writes.forEach(({ path, data }) => set(path, data)),
      };
    },
    runTransaction: async <T>(work: (transaction: unknown) => Promise<T>): Promise<T> => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const read = new Map<string, number>();
        const writes: { path: string; data: Doc; apply: () => void }[] = [];
        const result = await work({
          get: async (target: Ref) => {
            if (writes.length) throw new Error('Read after write in a transaction');
            await tick();
            read.set(target.path, versions.get(target.path) ?? 0);
            return snapshot(target.path);
          },
          set: (target: Ref, data: Doc) =>
            writes.push({ path: target.path, data, apply: () => set(target.path, data) }),
          update: (target: Ref, data: Doc) =>
            writes.push({ path: target.path, data, apply: () => update(target.path, data) }),
        });
        await tick();
        if ([...read].some(([path, version]) => (versions.get(path) ?? 0) !== version)) {
          stats.conflicts++;
          continue;
        }
        if (writes.length) hooks.commit?.(writes);
        writes.forEach((write) => write.apply());
        return result;
      }
      throw new Error('Transaction contention');
    },
  };

  const reset = () => {
    docs.clear();
    versions.clear();
    stats.conflicts = 0;
    for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
    generated = 0;
  };

  return { docs, stats, hooks, types, firestore, set, update, reset };
});

vi.mock('../../config/firebase', async () => {
  const { Timestamp, FieldValue } = await import('firebase-admin/firestore');
  Object.assign(fake.types, { Timestamp, FieldValue });
  return { firestore: fake.firestore, auth: {}, admin: {} };
});

const NOW = new Date('2026-12-01T10:00:00.000Z');
const CAMPAIGN = 'adminNotificationCampaigns/generated1';
const STALE_MS = 5 * 60 * 1000;
const DEFAULTS = { ...sendSettings };

let clock = NOW.getTime();
const advance = (ms: number) => {
  clock += ms;
  vi.setSystemTime(clock);
};

const token = (name: string) => `ExponentPushToken[${name}]`;
const uid = (i: number) => `u${String(i).padStart(5, '0')}`;
const ok = (messages: ExpoPushMessage[]): ExpoPushTicket[] =>
  messages.map(({ to }) => ({ status: 'ok', id: `ticket-${to as string}` }));
const dead: ExpoPushTicket = { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } };

/** The fake sender records every request. */
let requests: ExpoPushMessage[][];
let answer: (messages: ExpoPushMessage[], index: number) => Promise<ExpoPushTicket[]>;
const sentTo = () => requests.flat().map((m) => m.to as string);

let logged: ReturnType<typeof vi.spyOn>;
let libraryRequest: ReturnType<typeof vi.spyOn>;
let responses: string[];
let sleeps: number[];

beforeEach(() => {
  fake.reset();
  clock = NOW.getTime();
  requests = [];
  responses = [];
  answer = async (messages) => ok(messages);
  sleeps = [];
  Object.assign(sendSettings, DEFAULTS, {
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    push: async (messages: ExpoPushMessage[]) => {
      requests.push(messages);
      return answer(messages, requests.length - 1);
    },
  });
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  // The only place the Expo library reaches the network.
  libraryRequest = vi
    .spyOn(Expo.prototype as unknown as { requestAsync: () => Promise<unknown> }, 'requestAsync')
    .mockRejectedValue(new Error('network disabled'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  // No response or log line may carry a push token; errors are never logged as objects.
  expect(responses.join()).not.toContain('ExponentPushToken');
  expect(JSON.stringify(logged.mock.calls)).not.toContain('ExponentPushToken');
  expect(logged.mock.calls.every((args: unknown[]) => args.length === 1 && typeof args[0] === 'string')).toBe(true);
  Object.assign(sendSettings, DEFAULTS);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Result {
  status?: number;
  body?: any; // Response bodies differ per route and are asserted field by field.
}

async function call(
  handler: (req: never, res: Response) => Promise<void>,
  request: { body?: unknown; params?: unknown }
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
  const req = { params: {}, query: {}, admin: { role: 'admin', email: 'admin@example.com' }, ...request };
  await handler(req as unknown as Request as never, res as unknown as Response);
  return result;
}

const addUser = (id: string, fields: Record<string, unknown> = {}) =>
  fake.set(`users/${id}`, { name: id, expoPushToken: token(id), ...fields });
const seed = (count: number) => {
  for (let i = 0; i < count; i++) addUser(uid(i));
};

/** Creates a draft through the real endpoint; returns what a send must echo. */
async function draft(audience: unknown = { type: 'everyone' }) {
  const { status, body } = await call(CampaignController.create, {
    body: { title: 'Title', body: 'Body', audience },
  });
  expect(status).toBe(201);
  return {
    confirmToken: body.campaign.confirmToken as string,
    recipientCount: body.campaign.counts.deliverable as number,
  };
}

type Confirmation = Awaited<ReturnType<typeof draft>>;

/** Send and continue answers are kept to check them for tokens. */
async function recorded(result: Promise<Result>) {
  const value = await result;
  responses.push(JSON.stringify(value.body));
  return value;
}
const send = (body: unknown, id = 'generated1') =>
  recorded(call(CampaignController.send, { params: { id }, body }));
const resume = (id = 'generated1') => recorded(call(CampaignController.resume, { params: { id } }));

const campaign = () => fake.docs.get(CAMPAIGN)!;
const batchPath = (index: number) => `${CAMPAIGN}/batches/${String(index).padStart(5, '0')}`;
const batch = (index = 0) => fake.docs.get(batchPath(index))!;
const progress = (total: number, changes: Record<string, number> = {}) => ({
  total,
  pending: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  unknown: 0,
  ...changes,
});

/** Stored progress equals what the batch docs say, and the status follows them. */
function expectConsistent() {
  const counted: Record<string, number> = progress(campaign().counts.deliverable);
  const statuses: string[] = [];
  for (let i = 0; i < campaign().batchCount; i++) {
    statuses.push(batch(i).status);
    for (const { uids } of batch(i).messages) {
      for (const id of uids) counted[batch(i).results[id] ?? 'pending']++;
    }
  }
  expect(campaign().progress).toEqual(counted);
  const open = statuses.some((s) => s === 'pending' || s === 'claimed');
  expect(campaign().status).toBe(open ? 'sending' : 'sent');
}

/** A request that stays open until the test finishes it. */
function held() {
  let release!: () => void;
  let fail!: (error: Error) => void;
  let arrived!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const open = (messages: ExpoPushMessage[]) =>
    new Promise<ExpoPushTicket[]>((resolve, reject) => {
      release = () => resolve(ok(messages));
      fail = reject;
      arrived();
    });
  return { open, reached, release: () => release(), fail: (error: Error) => fail(error) };
}

describe('send', () => {
  it('sends the frozen list once, with the payload, and stores tickets and audit data', async () => {
    addUser('a');
    addUser('b', { expoPushToken: token('shared') });
    addUser('c', { expoPushToken: token('shared') });
    const confirmation = await draft();
    addUser('newcomer');

    expect(await send(confirmation)).toEqual({
      status: 200,
      body: { success: true, campaign: { status: 'sent', progress: progress(3, { sent: 3 }) } },
    });
    const payload = {
      title: 'Title',
      body: 'Body',
      sound: 'default',
      data: { type: 'admin_campaign', campaignId: 'generated1' },
    };
    expect(requests).toEqual([
      [
        { to: token('a'), ...payload },
        { to: token('shared'), ...payload },
      ],
    ]);
    expect(batch()).toMatchObject({
      status: 'done',
      results: { a: 'sent', b: 'sent', c: 'sent' },
      tickets: [
        { status: 'ok', id: `ticket-${token('a')}` },
        { status: 'ok', id: `ticket-${token('shared')}` },
      ],
    });
    const at = Timestamp.fromDate(NOW);
    expect(campaign()).toMatchObject({ status: 'sent', sendStartedAt: at, completedAt: at });
    expect(campaign().statusHistory).toEqual(
      ['draft', 'sending', 'sent'].map((status) => ({ status, at, by: 'admin@example.com' }))
    );
    expectConsistent();
    expect(libraryRequest).not.toHaveBeenCalled();
  });

  it('goes straight to sent when nobody is deliverable', async () => {
    fake.set('users/silent', { name: 'silent' });
    const result = await send(await draft());

    expect(result.body.campaign).toEqual({ status: 'sent', progress: progress(0) });
    expect(requests).toEqual([]);
    expect(campaign().completedAt).toEqual(Timestamp.fromDate(NOW));
    expect(campaign().statusHistory.map((s: { status: string }) => s.status)).toEqual(['draft', 'sent']);
    expect((await resume()).body.code).toBe('CAMPAIGN_NOT_SENDING');
  });

  it('matches tickets to messages by index, past skipped messages', async () => {
    ['a', 'b', 'c', 'd'].forEach((id) => addUser(id));
    const confirmation = await draft();
    fake.update('users/a', { expoPushToken: token('a2') });
    answer = async () => [
      { status: 'ok', id: 'id-b' },
      { status: 'error', message: `${token('c')} too big`, details: { error: 'MessageTooBig' } },
      { status: 'ok', id: 'id-d' },
    ];

    await send(confirmation);

    expect(batch().results).toEqual({ a: 'skipped', b: 'sent', c: 'failed', d: 'sent' });
    expect(batch().tickets).toEqual([
      null,
      { status: 'ok', id: 'id-b' },
      { status: 'error', error: 'MessageTooBig' },
      { status: 'ok', id: 'id-d' },
    ]);
    expectConsistent();
  });

  it('handles uids that are special as object keys', async () => {
    ['constructor', 'a.b'].forEach((id) => addUser(id));

    await send(await draft());

    expect(batch().results).toEqual({ constructor: 'sent', 'a.b': 'sent' });
    expectConsistent();
  });
});

describe('rejected calls', () => {
  const cases: [string, (c: Confirmation) => unknown][] = [
    ['no body', () => undefined],
    ['a wrong token', (c) => ({ ...c, confirmToken: 'x' })],
    ['no token', (c) => ({ recipientCount: c.recipientCount })],
    ['a wrong count', (c) => ({ ...c, recipientCount: 1 })],
    ['no count', (c) => ({ confirmToken: c.confirmToken })],
    ['a count as text', (c) => ({ ...c, recipientCount: '2' })],
  ];

  it.each(cases)('rejects a send with %s, changing nothing', async (_name, body) => {
    seed(2);
    const confirmation = await draft();
    const before = new Map(fake.docs);

    expect(await send(body(confirmation))).toMatchObject({
      status: 409,
      body: { success: false, code: 'CONFIRMATION_MISMATCH' },
    });
    expect(fake.docs).toEqual(before);
    expect(requests).toEqual([]);
  });

  it('rejects an expired draft, before looking at the confirmation', async () => {
    seed(1);
    const confirmation = await draft();
    advance(15 * 60 * 1000);

    for (const body of [{}, confirmation]) {
      expect(await send(body)).toMatchObject({ status: 410, body: { code: 'CAMPAIGN_EXPIRED' } });
    }
    expect(campaign().status).toBe('draft');
    expect(requests).toEqual([]);
  });

  it('answers NOT_DRAFT first for a campaign already sent, also when expired', async () => {
    seed(1);
    const confirmation = await draft();
    await send(confirmation);
    advance(60 * 60 * 1000);

    for (const body of [{}, confirmation]) {
      expect(await send(body)).toMatchObject({ status: 409, body: { code: 'CAMPAIGN_NOT_DRAFT' } });
    }
    expect(requests).toHaveLength(1);
  });

  it.each(['missing', 'generated1/batches/00000', '__name__'])('answers 404 for the id %j', async (id) => {
    seed(1);
    const confirmation = await draft();
    const notFound = { status: 404, body: { success: false, message: 'Campaign not found' } };

    expect(await send(confirmation, id)).toEqual(notFound);
    expect(await resume(id)).toEqual(notFound);
    expect(requests).toEqual([]);
  });

  it('does not continue a draft', async () => {
    seed(1);
    await draft();

    expect(await resume()).toMatchObject({ status: 409, body: { code: 'CAMPAIGN_NOT_SENDING' } });
    expect(requests).toEqual([]);
    expect(batch().status).toBe('pending');
  });
});

describe('re-check before sending', () => {
  const cases: [string, () => void][] = [
    ['changed their token', () => fake.update('users/b', { expoPushToken: token('new') })],
    ['logged out', () => fake.set('users/b', { name: 'b' })],
    ['left the audience', () => fake.update('users/b', { userType: 'coach' })],
    ['was suspended', () => fake.update('users/b', { suspended: true })],
    ['was deleted', () => void fake.docs.delete('users/b')],
    ['now shares the token with a new account', () => addUser('intruder', { expoPushToken: token('b') })],
  ];

  it.each(cases)('skips a user who %s', async (_name, change) => {
    ['a', 'b'].forEach((id) => addUser(id));
    const confirmation = await draft({ type: 'athletes' });
    change();

    const { body } = await send(confirmation);

    expect(sentTo()).toEqual([token('a')]);
    expect(batch().results).toEqual({ a: 'sent', b: 'skipped' });
    expect(body.campaign).toEqual({ status: 'sent', progress: progress(2, { sent: 1, skipped: 1 }) });
    expectConsistent();
  });

  it('calls Expo for nobody when a recipient moved to the token of another recipient', async () => {
    ['a', 'b'].forEach((id) => addUser(id));
    const confirmation = await draft();
    fake.update('users/b', { expoPushToken: token('a') });

    await send(confirmation);

    expect(requests).toEqual([]);
    expect(batch()).toMatchObject({ status: 'done', results: { a: 'skipped', b: 'skipped' } });
    expectConsistent();
  });

  it.each<[string, Record<string, unknown>]>([
    ['is suspended', { suspended: true }],
    ['changed token', { expoPushToken: token('other') }],
  ])('does not send to a shared device when one of its users %s', async (_name, change) => {
    addUser('a', { expoPushToken: token('shared') });
    addUser('b', { expoPushToken: token('shared') });
    addUser('c');
    const confirmation = await draft();
    fake.update('users/b', change);

    await send(confirmation);

    expect(sentTo()).toEqual([token('c')]);
    expect(batch().results).toEqual({ a: 'skipped', b: 'skipped', c: 'sent' });
  });

  it('keeps to the picked ids of a hand picked audience', async () => {
    ['a', 'b'].forEach((id) => addUser(id));
    await send(await draft({ type: 'users', userIds: ['a'] }));
    expect(sentTo()).toEqual([token('a')]);
  });

  it('re-reads before each batch', async () => {
    seed(201);
    sendSettings.parallelBatches = 1;
    const confirmation = await draft();
    answer = async (messages, index) => {
      if (index === 0) fake.update(`users/${uid(150)}`, { suspended: true });
      return ok(messages);
    };

    await send(confirmation);

    expect(requests.map((r) => r.length)).toEqual([100, 99, 1]);
    expect(sentTo()).not.toContain(token(uid(150)));
  });

  const unreadable = () => {
    throw Object.assign(new Error(token('a')), { code: 14 });
  };

  it.each<[string, () => void]>([
    ['the users', () => (fake.hooks.getAll = unreadable)],
    [
      'the token holders',
      () =>
        (fake.hooks.query = (spec) => {
          if (spec.where?.op === 'in') unreadable();
        }),
    ],
  ])('sends nothing when %s cannot be read, and continue can retry', async (_name, breakReads) => {
    seed(3);
    const confirmation = await draft();
    breakReads();

    expect(await send(confirmation)).toEqual({
      status: 500,
      body: { success: false, message: 'Failed to send campaign' },
    });
    expect(requests).toEqual([]);
    expect(batch()).toMatchObject({ status: 'pending', results: {}, error: { stage: 'recheck', code: '14' } });
    expect(batch()).not.toHaveProperty('claimId');
    expect(batch()).not.toHaveProperty('claimedAt');
    expectConsistent();
    expect(await resume()).toMatchObject({ status: 500, body: { message: 'Failed to continue campaign' } });
    expect(requests).toEqual([]);

    delete fake.hooks.getAll;
    delete fake.hooks.query;
    expect((await resume()).body.campaign.status).toBe('sent');
    expect(sentTo()).toHaveLength(3);
    expectConsistent();
  });

  it('finishes the batches in progress, then answers 500, when one cannot be re-checked', async () => {
    seed(600);
    const confirmation = await draft();
    fake.hooks.getAll = (paths) => {
      if (paths.includes(`users/${uid(100)}`)) throw new Error('unavailable');
    };

    expect((await send(confirmation)).status).toBe(500);

    expect([batch(0).status, batch(1).status, batch(2).status]).toEqual(['done', 'pending', 'done']);
    expect(batch(5).status).toBe('pending');
    expect(sentTo()).not.toContain(token(uid(100)));
    expectConsistent();
  });
});

describe('concurrency', () => {
  it('lets only one of several concurrent sends through', async () => {
    seed(250);
    const confirmation = await draft();

    const results = await Promise.all([send(confirmation), send(confirmation), send(confirmation)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.status === 409).map((r) => r.body.code)).toEqual([
      'CAMPAIGN_NOT_DRAFT',
      'CAMPAIGN_NOT_DRAFT',
    ]);
    expect(sentTo()).toHaveLength(250);
    expect(new Set(sentTo()).size).toBe(250);
    expect(fake.stats.conflicts).toBeGreaterThan(0);
    expectConsistent();
  });

  it('never claims a batch twice across a send and concurrent continues', async () => {
    seed(1000);
    const confirmation = await draft();
    let others: Promise<Result>[] = [];
    answer = async (messages, index) => {
      if (index === 0) others = [resume(), resume(), resume()];
      return ok(messages);
    };

    const first = await send(confirmation);
    const rest = await Promise.all(others);

    expect([first, ...rest].map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(requests).toHaveLength(10);
    expect(sentTo()).toHaveLength(1000);
    expect(new Set(sentTo()).size).toBe(1000);
    expect(fake.stats.conflicts).toBeGreaterThan(0);
    expect(campaign().progress).toEqual(progress(1000, { sent: 1000 }));
    expect(campaign().statusHistory.filter((s: { status: string }) => s.status === 'sent')).toHaveLength(1);
    expectConsistent();
  });

  it('stays sending, and leaves a recent claim alone, while its request is open', async () => {
    seed(1);
    const confirmation = await draft();
    const request = held();
    answer = request.open;
    const first = send(confirmation);
    await request.reached;
    advance(STALE_MS);

    expect((await resume()).body.campaign).toEqual({ status: 'sending', progress: progress(1, { pending: 1 }) });
    expect(batch().status).toBe('claimed');
    expect(requests).toHaveLength(1);

    request.release();
    expect((await first).body.campaign.status).toBe('sent');
    expectConsistent();
  });

  it('marks an old claim unknown and never sends it', async () => {
    seed(150);
    const confirmation = await draft();
    sendSettings.claimBudgetMs = 0;
    await send(confirmation);
    // A call that died after claiming batch 0.
    fake.update(batchPath(0), { status: 'claimed', claimId: 'dead', claimedAt: new Date(clock) });
    advance(STALE_MS + 1);
    sendSettings.claimBudgetMs = DEFAULTS.claimBudgetMs;

    const { body } = await resume();

    expect(body.campaign).toEqual({ status: 'sent', progress: progress(150, { sent: 50, unknown: 100 }) });
    expect(sentTo()).toEqual(Array.from({ length: 50 }, (_, i) => token(uid(100 + i))));
    expect(batch(0).status).toBe('unknown');
    expect((await resume()).status).toBe(409);
    expectConsistent();
  });

  it.each<[string, (request: ReturnType<typeof held>) => void, string, string]>([
    ['tickets', (r) => r.release(), 'done', 'sent'],
    ['a refusal', (r) => r.fail(Object.assign(new Error('no'), { statusCode: 400 })), 'failed_request', 'failed'],
    ['a network error', (r) => r.fail(new Error('socket')), 'unknown', 'unknown'],
  ])('records %s arriving after the claim was marked stale', async (_name, finish, status, result) => {
    seed(2);
    const confirmation = await draft();
    const request = held();
    answer = request.open;
    const first = send(confirmation);
    await request.reached;
    advance(STALE_MS + 1);

    expect((await resume()).body.campaign).toEqual({ status: 'sent', progress: progress(2, { unknown: 2 }) });
    const completedAt = campaign().completedAt;
    advance(1000);
    finish(request);

    expect((await first).body.campaign).toEqual({ status: 'sent', progress: progress(2, { [result]: 2 }) });
    expect(batch().status).toBe(status);
    expect(campaign().completedAt).toEqual(completedAt);
    expect(requests).toHaveLength(1);
    expectConsistent();
  });

  // The offset moves the late result across the steps of the stale marking.
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])('keeps the late result when it races the stale mark (%i)', async (ticks) => {
    seed(2);
    const confirmation = await draft();
    const request = held();
    answer = request.open;
    const first = send(confirmation);
    await request.reached;
    advance(STALE_MS + 1);

    const second = resume();
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
    request.release();
    await Promise.all([first, second]);

    expect(batch().results).toEqual({ [uid(0)]: 'sent', [uid(1)]: 'sent' });
    expect(requests).toHaveLength(1);
    expectConsistent();
  });
});

describe('batch transitions', () => {
  const outcome = {
    status: 'done' as const,
    results: { [uid(0)]: 'sent' as const },
    tickets: [{ status: 'ok' as const, id: 'x' }],
  };

  async function claimed() {
    seed(1);
    await CampaignModel.startSend('generated1', await draft(), new Date(clock), null);
    await CampaignModel.claimBatch('generated1', 0, 'mine', new Date(clock));
    return structuredClone(batch());
  }

  it('gives a batch to one claim only', async () => {
    await claimed();

    expect(await CampaignModel.claimBatch('generated1', 0, 'other', new Date(clock))).toBeNull();
    expect(batch().claimId).toBe('mine');
  });

  it('gives the same claim its batch again, and nobody else', async () => {
    const before = await claimed();

    expect(await CampaignModel.claimBatch('generated1', 0, 'mine', new Date(clock + 1))).toEqual(before);
    expect(await CampaignModel.claimBatch('generated1', 0, 'other', new Date(clock))).toBeNull();
    expect(batch()).toMatchObject({ claimId: 'mine', claimedAt: expect.anything() });
    expectConsistent();
  });

  it('lets only the claim holder release or complete it', async () => {
    const before = await claimed();

    await CampaignModel.releaseBatch('generated1', 0, 'other');
    await CampaignModel.completeBatch('generated1', 0, 'other', outcome, new Date(clock), null);

    expect(batch()).toMatchObject({ status: before.status, claimId: 'mine', results: {} });
    expectConsistent();
  });

  it('does not expire a claim that is not stale', async () => {
    await claimed();

    await CampaignModel.expireClaim('generated1', 0, new Date(clock + STALE_MS), null);

    expect(batch().status).toBe('claimed');
    expectConsistent();
  });

  it('never releases, expires or rewrites a completed batch', async () => {
    await claimed();
    await CampaignModel.completeBatch('generated1', 0, 'mine', outcome, new Date(clock), null);

    await CampaignModel.releaseBatch('generated1', 0, 'mine');
    await CampaignModel.expireClaim('generated1', 0, new Date(clock + 2 * STALE_MS), null);
    await CampaignModel.completeBatch(
      'generated1',
      0,
      'mine',
      { ...outcome, results: { [uid(0)]: 'failed' as const } },
      new Date(clock),
      null
    );

    expect(batch()).toMatchObject({ status: 'done', results: { [uid(0)]: 'sent' } });
    expectConsistent();
  });

  it('does not release a batch already marked unknown', async () => {
    await claimed();
    await CampaignModel.expireClaim('generated1', 0, new Date(clock + STALE_MS + 1), null);

    await CampaignModel.releaseBatch('generated1', 0, 'mine');

    expect(batch().status).toBe('unknown');
    expectConsistent();
  });
});

describe('time limits', () => {
  it('claims nothing after the budget, and continue finishes', async () => {
    seed(1000);
    const confirmation = await draft();
    answer = async (messages) => {
      advance(12_000);
      return ok(messages);
    };

    const first = await send(confirmation);

    expect(first.body.campaign.status).toBe('sending');
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.length).toBeLessThan(10);
    expectConsistent();
    for (let i = 0; i < 10 && campaign().status === 'sending'; i++) await resume();
    expect(sentTo()).toHaveLength(1000);
    expect(new Set(sentTo()).size).toBe(1000);
    expectConsistent();
  });

  it('claims nothing once 35 seconds have passed since the call started', async () => {
    seed(1);
    const confirmation = await draft();
    let reads = 0;
    sendSettings.now = () => new Date(reads++ === 0 ? clock : clock + 35_000);

    await send(confirmation);

    expect(requests).toEqual([]);
    expect(batch().status).toBe('pending');
    expect(batch()).not.toHaveProperty('claimId');
  });

  it('releases a batch instead of calling Expo too late in the call', async () => {
    seed(1);
    const confirmation = await draft();
    fake.hooks.getAll = () => advance(40_000);

    const { status, body } = await send(confirmation);

    expect(status).toBe(200);
    expect(body.campaign).toEqual({ status: 'sending', progress: progress(1, { pending: 1 }) });
    expect(requests).toEqual([]);
    expect(batch().status).toBe('pending');
    delete fake.hooks.getAll;
    await resume();
    expect(sentTo()).toHaveLength(1);
  });

  it('runs at most 3 requests at a time', async () => {
    seed(800);
    let running = 0;
    let most = 0;
    answer = async (messages) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return ok(messages);
    };

    await send(await draft());

    expect(most).toBe(3);
    expect(requests).toHaveLength(8);
  });

  it('keeps the limits below the 60 second function limit', () => {
    expect(DEFAULTS).toMatchObject({ claimBudgetMs: 35_000, parallelBatches: 3 });
    expect(DEFAULTS.sendDeadlineMs + DEFAULTS.sendTimeoutMs).toBeLessThan(60_000);
  });

  it('gives up a hanging request as unknown and never sends it again', async () => {
    seed(1);
    const confirmation = await draft();
    sendSettings.sendTimeoutMs = 20;
    answer = () => new Promise(() => {});

    const { body } = await send(confirmation);

    expect(body.campaign).toEqual({ status: 'sent', progress: progress(1, { unknown: 1 }) });
    expect(batch()).toMatchObject({ status: 'unknown', error: { stage: 'request', code: 'TIMEOUT' } });
    expect((await resume()).status).toBe(409);
    expect(requests).toHaveLength(1);
  });
});

describe('failures at or after the Expo call', () => {
  const expoError = (fields: Record<string, unknown>) =>
    Object.assign(new Error(`failed for ${token(uid(0))}`), fields);

  it.each<[string, Record<string, unknown>, 'failed_request' | 'unknown', 'failed' | 'unknown']>([
    [
      'too many experience ids',
      { statusCode: 400, code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', details: { '@a/b': [token(uid(0))] } },
      'failed_request',
      'failed',
    ],
    ['an unauthorized request', { statusCode: 401, code: 'UNAUTHORIZED' }, 'failed_request', 'failed'],
    ['a rate limit', { statusCode: 429 }, 'failed_request', 'failed'],
    ['a request timeout status', { statusCode: 408 }, 'unknown', 'unknown'],
    ['a server error', { statusCode: 502 }, 'unknown', 'unknown'],
    ['errors with status 200', { statusCode: 200 }, 'unknown', 'unknown'],
    ['a network error', { code: 'ECONNRESET' }, 'unknown', 'unknown'],
  ])('ends the batch on %s, without a retry', async (_name, fields, batchStatus, result) => {
    seed(101);
    const confirmation = await draft();
    answer = async (messages) => {
      if (messages.length === 100) throw expoError(fields);
      return ok(messages);
    };

    const { status, body } = await send(confirmation);

    expect(status).toBe(200);
    expect(body.campaign).toEqual({ status: 'sent', progress: progress(101, { sent: 1, [result]: 100 }) });
    expect(requests).toHaveLength(2);
    expect(batch()).toMatchObject({
      status: batchStatus,
      error: { stage: 'request', code: fields.code ?? null, statusCode: fields.statusCode ?? null },
    });
    expect(JSON.stringify(batch().error)).not.toContain('ExponentPushToken');
    expect(fake.docs.get(`users/${uid(0)}`)!.expoPushToken).toBe(token(uid(0)));
    expectConsistent();
  });

  it.each<[string, unknown]>([
    ['too few', []],
    ['not a list', undefined],
  ])('is unknown when the tickets are %s', async (_name, tickets) => {
    seed(2);
    answer = async () => tickets as ExpoPushTicket[];

    await send(await draft());

    expect(batch().status).toBe('unknown');
    expect(campaign().progress).toEqual(progress(2, { unknown: 2 }));
  });

  it('keeps the batch claimed when the outcome cannot be stored, answers sending, and never resends it', async () => {
    seed(2);
    const confirmation = await draft();
    fake.hooks.commit = (writes) => {
      if (writes.some((w) => w.data.status === 'done')) throw Object.assign(new Error('unavailable'), { code: 14 });
    };

    const first = await send(confirmation);
    expect(first.status).toBe(200);
    expect(first.body.campaign.status).toBe('sending');
    expect(sleeps).toEqual([200, 800, 2_000]);
    delete fake.hooks.commit;

    expect(batch().status).toBe('claimed');
    expectConsistent();
    expect((await resume()).body.campaign.status).toBe('sending');
    advance(STALE_MS + 1);
    expect((await resume()).body.campaign.progress).toEqual(progress(2, { unknown: 2 }));
    expect(requests).toHaveLength(1);
    expectConsistent();
  });

  it('stores the outcome when a retry of the store succeeds', async () => {
    seed(2);
    const confirmation = await draft();
    let failures = 2;
    fake.hooks.commit = (writes) => {
      if (failures > 0 && writes.some((w) => w.data.status === 'done')) {
        failures--;
        throw new Error('unavailable');
      }
    };

    expect((await send(confirmation)).body.campaign.status).toBe('sent');

    expect(sleeps).toEqual([200, 800]);
    expect(batch().status).toBe('done');
    expect(requests).toHaveLength(1);
    expectConsistent();
  });

  it('sends nothing for a claim whose release also fails', async () => {
    seed(1);
    const confirmation = await draft();
    fake.hooks.getAll = () => {
      throw new Error('unavailable');
    };
    fake.hooks.commit = (writes) => {
      if (writes.some((w) => w.data.error)) throw new Error('unavailable');
    };

    expect((await send(confirmation)).status).toBe(500);

    expect(batch().status).toBe('claimed');
    expect(requests).toEqual([]);
  });
});

describe('DeviceNotRegistered', () => {
  const stored = (id: string) => fake.docs.get(`users/${id}`)!.expoPushToken;

  it('removes the dead token from every user of the message, and no other', async () => {
    addUser('a', { expoPushToken: token('shared') });
    addUser('b', { expoPushToken: token('shared') });
    addUser('c');
    answer = async () => [dead, { status: 'ok', id: 'x' }];

    await send(await draft());

    expect([stored('a'), stored('b'), stored('c')]).toEqual([undefined, undefined, token('c')]);
    expect(batch().results).toEqual({ a: 'failed', b: 'failed', c: 'sent' });
  });

  it('keeps a token registered during the send', async () => {
    addUser('a');
    answer = async () => {
      fake.update('users/a', { expoPushToken: token('fresh') });
      return [dead];
    };

    await send(await draft());

    expect(stored('a')).toBe(token('fresh'));
    expect(batch().results).toEqual({ a: 'failed' });
  });

  it('does not change the send results when the removal fails', async () => {
    addUser('a');
    addUser('b');
    const confirmation = await draft();
    answer = async () => [dead, { status: 'ok', id: 'x' }];
    fake.hooks.commit = (writes) => {
      if (writes.some((w) => w.path === 'users/a')) throw Object.assign(new Error(token('a')), { code: 14 });
    };

    const { status, body } = await send(confirmation);

    expect(status).toBe(200);
    expect(body.campaign.progress).toEqual(progress(2, { sent: 1, failed: 1 }));
    expect(stored('a')).toBe(token('a'));
    expect(logged).toHaveBeenCalledWith('removeDeadPushToken error: Error (code 14)');
  });
});

describe('the Expo library sender', () => {
  const messages = Array.from({ length: 100 }, (_, i) => ({ to: token(uid(i)) }));

  it('makes one request for a full batch', async () => {
    libraryRequest.mockResolvedValue(ok(messages));

    await DEFAULTS.push(messages);

    expect(libraryRequest).toHaveBeenCalledTimes(1);
  });

  it('repeats a rate limited request, and no other', async () => {
    libraryRequest.mockRejectedValueOnce(Object.assign(new Error('slow down'), { statusCode: 429 }));
    libraryRequest.mockResolvedValue(ok(messages));
    await DEFAULTS.push(messages);
    expect(libraryRequest).toHaveBeenCalledTimes(2);

    libraryRequest.mockClear();
    libraryRequest.mockRejectedValue(Object.assign(new Error('broken'), { statusCode: 500 }));
    await expect(DEFAULTS.push(messages)).rejects.toThrow('broken');
    expect(libraryRequest).toHaveBeenCalledTimes(1);
  });
});
