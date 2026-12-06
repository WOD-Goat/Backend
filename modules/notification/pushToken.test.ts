import { beforeEach, describe, expect, it, vi } from 'vitest';
import NotificationModel from './model';

// No Firebase in this test: an in-memory users collection. Like the SDK, a
// snapshot cursor needs the ordered field, and a transaction reads before it
// writes, allows 500 writes and commits all or nothing.
const fake = vi.hoisted(() => {
  type Doc = Record<string, unknown>;
  interface Snapshot {
    id: string;
    ref: { id: string };
    exists: boolean;
    data: () => Doc | undefined;
  }
  interface Filter {
    op: string;
    value: unknown;
    limit: number;
    after?: Snapshot;
  }
  const users = new Map<string, Doc>();
  const stats = { transactions: 0, writes: 0 };

  const snapshot = (id: string): Snapshot => {
    const stored = users.get(id);
    const copy = stored && { ...stored };
    return { id, ref: { id }, exists: stored !== undefined, data: () => copy };
  };

  const position = (token: unknown, id: string) => `${String(token)}\u0000${id}`;

  const run = ({ op, value, limit, after }: Filter) => {
    let start = '';
    if (after) {
      const token = after.data()?.expoPushToken;
      if (token === undefined) throw new Error('Field "expoPushToken" is missing in the cursor');
      start = position(token, after.id);
    }
    const docs = [...users]
      .filter(([, d]) => d.expoPushToken !== undefined && d.expoPushToken !== null)
      .filter(([, d]) => op !== '==' || d.expoPushToken === value)
      .filter(([, d]) => op !== 'in' || (value as unknown[]).includes(d.expoPushToken))
      .map(([id, d]) => ({ id, at: position(d.expoPushToken, id) }))
      .filter(({ at }) => at > start)
      .sort((a, b) => (a.at < b.at ? -1 : 1))
      .slice(0, limit)
      .map(({ id }) => snapshot(id));
    return { docs, size: docs.length, empty: docs.length === 0 };
  };

  const query = (filter: Filter) => ({
    filter,
    limit: (limit: number) => query({ ...filter, limit }),
    startAfter: (after: Snapshot) => query({ ...filter, after }),
    get: async () => run(filter),
  });

  const apply = (id: string, update: Doc, isDelete: (v: unknown) => boolean) => {
    const next = { ...users.get(id) };
    for (const [key, value] of Object.entries(update)) {
      if (isDelete(value)) delete next[key];
      else next[key] = value;
    }
    users.set(id, next);
  };

  const firestore = (isDelete: (v: unknown) => boolean) => ({
    collection: () => ({
      doc: (id: string) => ({
        id,
        get: async () => snapshot(id),
        update: async (update: Doc) => apply(id, update, isDelete),
      }),
      where: (_field: string, op: string, value: unknown) => query({ op, value, limit: Infinity }),
    }),
    runTransaction: async (body: (transaction: unknown) => Promise<unknown>) => {
      stats.transactions++;
      const writes: { id: string; update: Doc }[] = [];
      const result = await body({
        get: async (target: { id?: string; filter?: Filter }) => {
          if (writes.length > 0) throw new Error('Transaction read after write');
          return target.filter ? run(target.filter) : snapshot(target.id as string);
        },
        update: (ref: { id: string }, update: Doc) => writes.push({ id: ref.id, update }),
      });
      if (writes.length > 500) throw new Error('Too many writes');
      if (writes.some(({ id }) => !users.has(id))) throw new Error('No document to update');
      writes.forEach(({ id, update }) => apply(id, update, isDelete));
      stats.writes = writes.length;
      return result;
    },
  });

  return { users, stats, firestore };
});

vi.mock('../../config/firebase', async () => {
  const { FieldValue: Value } = await import('firebase-admin/firestore');
  return {
    firestore: fake.firestore((v) => v instanceof Value && v.isEqual(Value.delete())),
  };
});

const TOKEN = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const OTHER = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';
const OLD = new Date('2026-01-01T00:00:00.000Z');
const holder = (token: string) => ({
  expoPushToken: token,
  expoPushTokenUpdatedAt: OLD,
  name: 'Sam',
});

beforeEach(() => {
  fake.users.clear();
  fake.stats.transactions = 0;
  fake.stats.writes = 0;
});

describe('NotificationModel.getUsersWithTokensPaginated', () => {
  const seed = (count: number) => {
    for (let i = 1; i <= count; i++) fake.users.set(`u${i}`, { expoPushToken: `token-${i}` });
  };

  it.each([
    ['the last user of a page', ['u2']],
    ['every user of a page', ['u1', 'u2']],
  ])('continues after the token of %s is removed', async (_name, removed) => {
    seed(5);
    const seen: string[] = [];
    for await (const page of NotificationModel.getUsersWithTokensPaginated(2)) {
      seen.push(...page.map((user) => user.uid));
      if (seen.length === 2) {
        for (const uid of removed) {
          fake.users.get(uid)!.expoPushToken = undefined;
        }
      }
    }
    expect(seen).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
  });

  it('stops after a full last page', async () => {
    seed(4);
    const pages: string[][] = [];
    for await (const page of NotificationModel.getUsersWithTokensPaginated(2)) {
      pages.push(page.map((user) => user.uid));
    }
    expect(pages).toEqual([['u1', 'u2'], ['u3', 'u4']]);
  });
});

describe('NotificationModel.upsertPushToken', () => {
  it('moves the token to the caller in one transaction', async () => {
    fake.users.set('caller', holder(OTHER));
    fake.users.set('a', holder(TOKEN));
    fake.users.set('b', holder(TOKEN));
    fake.users.set('unrelated', holder(OTHER));

    await NotificationModel.upsertPushToken('caller', TOKEN);

    expect(fake.stats).toEqual({ transactions: 1, writes: 3 });
    expect(fake.users.get('caller')).toMatchObject({
      expoPushToken: TOKEN,
      expoPushTokenUpdatedAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect(fake.users.get('caller')!.expoPushTokenUpdatedAt).not.toEqual(OLD);
    for (const uid of ['a', 'b']) {
      expect(fake.users.get(uid)).toEqual({ name: 'Sam', updatedAt: expect.any(Date) });
    }
    expect(fake.users.get('unrelated')).toEqual(holder(OTHER));
  });

  it('clears a holder that stored the other spelling of the token', async () => {
    fake.users.set('caller', holder(OTHER));
    fake.users.set('a', holder('ExpoPushToken[aaaaaaaaaaaaaaaaaaaaaa]'));

    await NotificationModel.upsertPushToken('caller', TOKEN);

    expect(fake.users.get('a')).toEqual({ name: 'Sam', updatedAt: expect.any(Date) });
  });

  it('keeps the token and restamps it when the caller already holds it', async () => {
    fake.users.set('caller', holder(TOKEN));
    await NotificationModel.upsertPushToken('caller', TOKEN);
    expect(fake.stats.writes).toBe(1);
    expect(fake.users.get('caller')!.expoPushToken).toBe(TOKEN);
    expect(fake.users.get('caller')!.expoPushTokenUpdatedAt).not.toEqual(OLD);
  });

  it('changes nothing when the caller does not exist', async () => {
    fake.users.set('a', holder(TOKEN));
    await expect(NotificationModel.upsertPushToken('ghost', TOKEN)).rejects.toThrow('User not found');
    expect(fake.users.get('a')).toEqual(holder(TOKEN));
    expect(fake.users.has('ghost')).toBe(false);
  });

  it('stays within 500 writes and clears the rest on the next registration', async () => {
    fake.users.set('caller', holder(OTHER));
    for (let i = 0; i < 600; i++) fake.users.set(`h${i}`, holder(TOKEN));
    const others = () =>
      [...fake.users].filter(([id, d]) => id !== 'caller' && d.expoPushToken === TOKEN).length;

    await NotificationModel.upsertPushToken('caller', TOKEN);
    expect(fake.stats.writes).toBe(500);
    expect(others()).toBe(101);

    await NotificationModel.upsertPushToken('caller', TOKEN);
    expect(others()).toBe(0);
    expect(fake.users.get('caller')!.expoPushToken).toBe(TOKEN);
  });
});

describe('NotificationModel.removePushToken', () => {
  it('removes the token and its stamp', async () => {
    fake.users.set('u1', holder(TOKEN));
    await NotificationModel.removePushToken('u1');
    expect(fake.users.get('u1')).toEqual({ name: 'Sam', updatedAt: expect.any(Date) });
  });
});
