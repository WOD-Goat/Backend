import type { Request, Response } from 'express';
import Expo, { type ExpoPushReceipt } from 'expo-server-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CampaignController from './campaignController';
import { receiptSettings } from './campaignReceipts';
import NotificationModel from './model';

// No Firebase and no Expo in this test: a small in-memory Firestore (docs,
// subcollections, update, orderBy desc with startAfter and limit) and a fake
// receipt fetcher.
const fake = vi.hoisted(() => {
  type Doc = Record<string, any>; // Stored docs are asserted field by field.
  interface Spec {
    collection: string;
    desc?: boolean;
    after?: string;
    limit?: number;
  }
  const docs = new Map<string, Doc>();

  const ref = (path: string): any => ({
    id: path.slice(path.lastIndexOf('/') + 1),
    path,
    get: async () => snapshot(path),
    update: async (data: Doc) => {
      if (!docs.has(path)) throw new Error('No document to update');
      docs.set(path, { ...docs.get(path), ...structuredClone(data) });
    },
    collection: (name: string) => collection(`${path}/${name}`),
  });
  const snapshot = (path: string): any => ({
    id: path.slice(path.lastIndexOf('/') + 1),
    path,
    exists: docs.has(path),
    data: () => (docs.has(path) ? structuredClone(docs.get(path)) : undefined),
  });
  const query = (spec: Spec): any => ({
    orderBy: (_field: string, direction?: string) => query({ ...spec, desc: direction === 'desc' }),
    startAfter: (after: any) => query({ ...spec, after: after.path }),
    limit: (limit: number) => query({ ...spec, limit }),
    get: async () => {
      const prefix = `${spec.collection}/`;
      let paths = [...docs.keys()].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'));
      // Sorted by creation time, as the real query is; ids here are zero padded.
      paths.sort((a, b) => String(docs.get(a)?.createdAt).localeCompare(String(docs.get(b)?.createdAt)));
      if (spec.desc) paths.reverse();
      if (spec.after) paths = paths.slice(paths.indexOf(spec.after) + 1);
      return { docs: paths.slice(0, spec.limit ?? Infinity).map(snapshot) };
    },
  });
  const collection = (name: string): any => ({
    ...query({ collection: name }),
    doc: (id: string) => ref(`${name}/${id}`),
  });

  return { docs, firestore: { collection }, reset: () => docs.clear() };
});

vi.mock('../../config/firebase', () => ({ firestore: fake.firestore, auth: {}, admin: {} }));

const COMPLETED = new Date('2026-12-01T10:00:00.000Z');
const READY = new Date(COMPLETED.getTime() + 15 * 60 * 1000);
const PATH = (id: string) => `adminNotificationCampaigns/${id}`;
const token = (name: string) => `ExponentPushToken[${name}]`;
const ok = { status: 'ok' } as const;
const dead: ExpoPushReceipt = { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } };

let now: Date;
let requests: string[][];
let answer: (ids: string[]) => Promise<Record<string, ExpoPushReceipt>>;
let removeToken: ReturnType<typeof vi.spyOn>;
let logged: ReturnType<typeof vi.spyOn>;
const DEFAULTS = { ...receiptSettings };

interface Result {
  status?: number;
  body?: any; // Bodies differ per route and are asserted field by field.
}

async function call(handler: (req: never, res: Response) => Promise<void>, request: object): Promise<Result> {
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
  await handler({ params: {}, query: {}, ...request } as unknown as Request as never, res as unknown as Response);
  return result;
}

const receipts = (id = 'c1') => call(CampaignController.receipts, { params: { id } });
const list = (query: Record<string, unknown> = {}) => call(CampaignController.list, { query });

function addCampaign(id: string, fields: Record<string, unknown> = {}) {
  fake.docs.set(PATH(id), {
    status: 'sent',
    audience: { type: 'everyone' },
    title: 'T',
    body: 'B',
    createdBy: 'admin@example.com',
    createdAt: COMPLETED,
    expiresAt: COMPLETED,
    sendStartedAt: COMPLETED,
    completedAt: COMPLETED,
    confirmToken: 'secret-confirm',
    counts: { matched: 0, deliverable: 0, devices: 0, excludedByReason: {} },
    progress: { total: 0, pending: 0, sent: 0, failed: 0, skipped: 0, unknown: 0 },
    batchCount: 0,
    ...fields,
  });
}

/** A batch of messages, one user each; `tickets` in the same order. */
function addBatch(id: string, index: number, names: string[], tickets: unknown[], extra: Record<string, unknown> = {}) {
  fake.docs.set(`${PATH(id)}/batches/${String(index).padStart(5, '0')}`, {
    index,
    status: 'done',
    messages: names.map((name) => ({ token: token(name), uids: [name] })),
    results: {},
    tickets,
    ...extra,
  });
}
const ticket = (name: string) => ({ status: 'ok', id: `r-${name}` });
const batchDoc = (index = 0) => fake.docs.get(`${PATH('c1')}/batches/${String(index).padStart(5, '0')}`)!;

beforeEach(() => {
  fake.reset();
  now = READY;
  requests = [];
  answer = async (ids) => Object.fromEntries(ids.map((id) => [id, ok]));
  Object.assign(receiptSettings, DEFAULTS, {
    now: () => now,
    chunk: (ids: string[]) => new Expo().chunkPushNotificationReceiptIds(ids),
    fetch: async (ids: string[]) => {
      requests.push(ids);
      return answer(ids);
    },
  });
  removeToken = vi.spyOn(NotificationModel, 'removePushTokenIfCurrent').mockResolvedValue(true);
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  expect(JSON.stringify(logged.mock.calls)).not.toContain('ExponentPushToken');
  expect(logged.mock.calls.every((args: unknown[]) => args.length === 1 && typeof args[0] === 'string')).toBe(true);
  Object.assign(receiptSettings, DEFAULTS);
  vi.restoreAllMocks();
});

describe('POST receipts', () => {
  it('is 404 for an unknown or malformed id', async () => {
    expect((await receipts('nope')).status).toBe(404);
    expect((await receipts('a/b')).status).toBe(404);
  });

  it.each([
    ['a draft', { status: 'draft', completedAt: null }, null],
    ['a campaign still sending', { status: 'sending', completedAt: null }, null],
    ['a campaign finished 14 minutes ago', {}, new Date(READY).toISOString()],
  ])('is 409 TOO_EARLY for %s', async (_name, fields, availableAt) => {
    addCampaign('c1', fields);
    addBatch('c1', 0, ['a'], [ticket('a')]);
    if (availableAt) now = new Date(READY.getTime() - 60_000);

    const { status, body } = await receipts();

    expect(status).toBe(409);
    expect(body).toEqual({ success: false, code: 'TOO_EARLY', message: expect.any(String), availableAt });
    expect(requests).toEqual([]);
  });

  it('counts delivered, errors, pending and removed tokens, and stores them', async () => {
    addCampaign('c1');
    addBatch('c1', 0, ['a', 'b', 'c', 'd', 'e'], [
      ticket('a'),
      ticket('b'),
      ticket('c'),
      { status: 'error', error: 'MessageRateExceeded' },
      null,
    ]);
    answer = async () => ({ 'r-a': ok, 'r-b': dead });

    const { status, body } = await receipts();

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, delivered: 1, errors: 1, tokensRemoved: 1, pending: 1 });
    expect(removeToken).toHaveBeenCalledTimes(1);
    expect(removeToken).toHaveBeenCalledWith('b', token('b'));
    expect(fake.docs.get(PATH('c1'))!.receipts).toMatchObject({ delivered: 1, errors: 1, tokensRemoved: 1, pending: 1 });
    expect(batchDoc().receipts).toEqual([ok, { status: 'error', error: 'DeviceNotRegistered', removed: 1 }, null, null, null]);
  });

  it('does not remove a token that is no longer current', async () => {
    addCampaign('c1');
    addBatch('c1', 0, ['a'], [ticket('a')]);
    answer = async () => ({ 'r-a': dead });
    removeToken.mockResolvedValue(false);

    expect((await receipts()).body).toMatchObject({ errors: 1, tokensRemoved: 0 });
  });

  it('is repeatable: resolved messages are not fetched or removed again', async () => {
    addCampaign('c1');
    addBatch('c1', 0, ['a', 'b', 'c'], [ticket('a'), ticket('b'), ticket('c')]);
    answer = async () => ({ 'r-a': ok, 'r-b': dead });

    const first = await receipts();
    answer = async (ids) => (ids.includes('r-c') ? { 'r-c': ok } : {});
    const second = await receipts();

    expect(first.body).toMatchObject({ delivered: 1, errors: 1, tokensRemoved: 1, pending: 1 });
    expect(second.body).toEqual({ success: true, delivered: 2, errors: 1, tokensRemoved: 1, pending: 0 });
    expect(requests).toEqual([['r-a', 'r-b', 'r-c'], ['r-c']]);
    expect(removeToken).toHaveBeenCalledTimes(1);

    // Once all are resolved, nothing is fetched at all.
    const third = await receipts();
    expect(third.body).toEqual(second.body);
    expect(requests).toHaveLength(2);
  });

  it('keeps the other chunks when a request fails or times out', async () => {
    addCampaign('c1');
    const names = Array.from({ length: 1500 }, (_, i) => `u${i}`);
    addBatch('c1', 0, names, names.map(ticket));
    let calls = 0;
    answer = async (ids) => {
      if (calls++ === 0) throw Object.assign(new Error('boom ExponentPushToken[u1]'), { code: 'ECONNRESET' });
      return Object.fromEntries(ids.map((id) => [id, ok]));
    };

    const { status, body } = await receipts();

    expect(status).toBe(200);
    expect(requests.map((r) => r.length)).toEqual([300, 300, 300, 300, 300]);
    expect(body).toEqual({ success: true, delivered: 1200, errors: 0, tokensRemoved: 0, pending: 300 });
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it('gives up on a request that does not answer', async () => {
    addCampaign('c1');
    addBatch('c1', 0, ['a'], [ticket('a')]);
    receiptSettings.timeoutMs = 5;
    receiptSettings.fetch = () => new Promise(() => {});

    expect((await receipts()).body).toEqual({ success: true, delivered: 0, errors: 0, tokensRemoved: 0, pending: 1 });
  });

  it('leaves a message pending when its token could not be removed, and retries it', async () => {
    addCampaign('c1');
    addBatch('c1', 0, ['a'], [ticket('a')]);
    answer = async () => ({ 'r-a': dead });
    removeToken.mockRejectedValueOnce(new Error('down'));

    expect((await receipts()).body).toMatchObject({ errors: 0, pending: 1 });
    expect((await receipts()).body).toMatchObject({ errors: 1, tokensRemoved: 1, pending: 0 });
  });

  it('answers 500 without details when the batches cannot be read', async () => {
    addCampaign('c1');
    vi.spyOn(fake.firestore, 'collection').mockImplementation(() => {
      throw new Error('down');
    });

    expect(await receipts()).toEqual({ status: 500, body: { success: false, message: 'Failed to check delivery' } });
  });

  it('never returns tokens', async () => {
    addCampaign('c1');
    addBatch('c1', 0, ['a'], [ticket('a')]);
    expect(JSON.stringify((await receipts()).body)).not.toContain('ExponentPushToken');
  });
});

describe('GET campaigns', () => {
  const seedMany = (count: number) => {
    for (let i = 0; i < count; i++) {
      addCampaign(`c${String(i).padStart(3, '0')}`, {
        createdAt: new Date(COMPLETED.getTime() + i * 1000).toISOString(),
        ...(i === 0 && { status: 'draft', completedAt: null }),
      });
    }
  };

  it('is empty without campaigns', async () => {
    expect(await list()).toEqual({ status: 200, body: { success: true, items: [], nextCursor: null } });
  });

  it('lists newest first, drafts included, without the confirm token or batches', async () => {
    seedMany(3);
    addBatch('c000', 0, ['a'], [ticket('a')]);
    const { status, body } = await list();

    expect(status).toBe(200);
    expect(body.items.map((c: { id: string }) => c.id)).toEqual(['c002', 'c001', 'c000']);
    expect(body.items[2]).toMatchObject({ status: 'draft', completedAt: null, title: 'T' });
    expect(body.nextCursor).toBeNull();
    expect(JSON.stringify(body)).not.toContain('secret-confirm');
    expect(JSON.stringify(body)).not.toContain('ExponentPushToken');
  });

  it('defaults to 20 and pages with the cursor', async () => {
    seedMany(25);
    const first = await list();
    expect(first.body.items).toHaveLength(20);
    expect(first.body.nextCursor).toBe(first.body.items[19].id);

    const second = await list({ cursor: first.body.nextCursor });
    expect(second.body.items.map((c: { id: string }) => c.id)).toEqual(['c004', 'c003', 'c002', 'c001', 'c000']);
    expect(second.body.nextCursor).toBeNull();
  });

  it('has no next page when the last page is exactly full', async () => {
    seedMany(3);
    const { body } = await list({ limit: '3' });
    expect(body.items).toHaveLength(3);
    expect(body.nextCursor).toBeNull();
  });

  it('ignores an unknown cursor', async () => {
    seedMany(2);
    expect((await list({ cursor: 'ghost' })).body.items).toHaveLength(2);
  });

  it.each([['0'], ['101'], ['-1'], ['1.5'], ['abc'], [''], [['1', '2']], [{ a: '1' }]])('rejects limit %j', async (limit) => {
    expect(await list({ limit })).toEqual({ status: 400, body: { success: false, message: expect.any(String) } });
  });

  it.each([['a/b'], [''], [['c1']], ['x'.repeat(200)]])('rejects cursor %j', async (cursor) => {
    expect((await list({ cursor })).status).toBe(400);
  });

  it('accepts the limit bounds', async () => {
    expect((await list({ limit: '1' })).status).toBe(200);
    expect((await list({ limit: '100' })).status).toBe(200);
  });
});
