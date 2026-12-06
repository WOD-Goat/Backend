import { describe, expect, it } from 'vitest';
import {
  MAX_CHUNK_BYTES,
  chunkBySize,
  chunkEntries,
  encodeListCursor,
  parseListCursor,
  toBatches,
  toCounts,
  toExcludedChunks,
  type CampaignMessage,
} from './campaign';

const message = (token: string, ...uids: string[]): CampaignMessage => ({ token, uids });

describe('chunkBySize', () => {
  it('limits both the number of items and their summed size', () => {
    expect(chunkBySize([1, 1, 1, 5, 1, 9, 1], 2, 5, (n) => n)).toEqual([[1, 1], [1], [5], [1], [9], [1]]);
    expect(chunkBySize([], 2, 5, () => 1)).toEqual([]);
  });
});

describe('toBatches', () => {
  it('holds at most 100 messages per batch, whatever the number of users', () => {
    const messages = Array.from({ length: 250 }, (_, i) => message(`t${i}`, `a${i}`, `b${i}`));
    const batches = toBatches(messages);

    expect(batches.map((b) => [b.index, b.status, b.messages.length])).toEqual([
      [0, 'pending', 100],
      [1, 'pending', 100],
      [2, 'pending', 50],
    ]);
    expect(batches.flatMap((b) => b.messages)).toEqual(messages);
    expect(batches[0].results).toEqual({});
  });

  it('keeps all users of one device in one message, within the doc size budget', () => {
    const uids = (prefix: string) => Array.from({ length: 6000 }, (_, i) => `${prefix}${String(i).padStart(39, '0')}`);
    const batches = toBatches([message('t1', ...uids('a')), message('t2', ...uids('b')), message('t3', 'c')]);

    expect(batches.map((b) => b.messages.map((m) => m.token))).toEqual([['t1'], ['t2', 't3']]);
    expect(batches[0].messages[0].uids).toHaveLength(6000);
    for (const batch of batches) {
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(MAX_CHUNK_BYTES);
    }
  });
});

describe('toExcludedChunks', () => {
  it('splits at 500 users, and earlier for very long ids', () => {
    const short = Array.from({ length: 1001 }, (_, i) => ({ uid: `u${i}`, reason: 'no_token' as const }));
    expect(toExcludedChunks(short).map((c) => [c.index, c.users.length])).toEqual([
      [0, 500],
      [1, 500],
      [2, 1],
    ]);

    const long = Array.from({ length: 500 }, (_, i) => ({ uid: `${i}`.padEnd(1500, 'x'), reason: 'no_token' as const }));
    const chunks = toExcludedChunks(long);
    expect(chunks.flatMap((c) => c.users)).toEqual(long);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThan(MAX_CHUNK_BYTES);
    }
  });
});

describe('toCounts', () => {
  it('lists every reason and matches deliverable plus excluded', () => {
    expect(
      toCounts(3, 2, [
        { uid: 'a', reason: 'no_token' },
        { uid: 'b', reason: 'no_token' },
        { uid: 'c', reason: 'shared_device' },
      ])
    ).toEqual({
      matched: 6,
      deliverable: 3,
      devices: 2,
      excludedByReason: {
        no_token: 2,
        invalid_token: 0,
        suspended: 0,
        coach_inactive: 0,
        shared_device: 1,
        changed_since_preview: 0,
      },
    });
  });
});

describe('chunkEntries', () => {
  it('lists users without tokens, pending unless a result is recorded', () => {
    const batch = { messages: [message('secret', 'a', 'constructor'), message('other', 'b')], results: { b: 'sent' } };
    expect(chunkEntries('included', batch)).toEqual([
      { uid: 'a', result: 'pending' },
      { uid: 'constructor', result: 'pending' },
      { uid: 'b', result: 'sent' },
    ]);
  });
});

describe('list cursor', () => {
  it('round trips within its list', () => {
    const cursor = encodeListCursor('excluded', { chunk: 2, offset: 7 });
    expect(parseListCursor('excluded', cursor, 3)).toEqual({ chunk: 2, offset: 7 });
  });

  it.each([
    undefined,
    '',
    'abc',
    'excluded:1',
    'excluded:-1:0',
    'excluded:3:0',
    'included:1:0',
    ['excluded:1:0'],
  ])('reads %j as the start', (value) => {
    expect(parseListCursor('excluded', value, 3)).toEqual({ chunk: 0, offset: 0 });
  });
});
