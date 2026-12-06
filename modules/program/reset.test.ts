import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  healFromResults,
  type ProgramContext,
  type ProgressState,
  type StoredResult,
} from './progress';
import { memberToProgressState, progressStateToMember, toUserProgress } from './progressMapping';
import { parseSkipBody } from './skip';
import { MAX_RESET_WRITES, applyReset, parseResetBody, resetWriteCount, validateResetDay } from './reset';

const TODAY = '2026-03-10';
const NOW = new Date('2026-03-10T10:00:00.000Z');
const ctx: ProgramContext = {
  durationDays: 6,
  workoutAddedOn: Object.fromEntries([1, 2, 3, 4, 5, 6].map((day) => [day, '2026-03-01'])),
};

/** Day 5 is current; 1, 2 and 4 are done, 3 was missed, 4 completed today. */
function state(overrides: Partial<ProgressState> = {}): ProgressState {
  return {
    currentDay: 5,
    currentSince: '2026-03-11',
    lockedUntil: '2026-03-11',
    startLocalDate: '2026-03-01',
    completedDays: [1, 2, 4],
    restDays: [2],
    completedOn: { '1': '2026-03-05', '4': '2026-03-10' },
    completedWorkoutIds: ['w1', 'w4'],
    missedDays: [3],
    skips: [{ fromDay: 2, toDay: 4, at: new Date('2026-03-06T00:00:00Z') }],
    completedAt: null,
    ...overrides,
  };
}

const context = (ids: string[], by = 'coach1') => ({
  today: TODAY,
  now: NOW,
  by,
  workoutIdsOnResetDays: new Set(ids),
});

function reset(current: ProgressState, toDay: number, ids: string[], reason?: string): ProgressState {
  const decision = applyReset(current, { toDay, ...(reason ? { reason } : {}) }, context(ids));
  if (!decision.ok) throw new Error(decision.message);
  return decision.state;
}

describe('applyReset', () => {
  it('removes days >= toDay and keeps earlier ones', () => {
    const next = reset(state(), 2, ['w2', 'w3', 'w4', 'w5', 'w6']);
    expect(next.completedDays).toEqual([1]);
    expect(next.restDays).toEqual([]);
    expect(next.missedDays).toEqual([]);
    expect(next.completedOn).toEqual({ '1': '2026-03-05' });
    expect(next.completedWorkoutIds).toEqual(['w1']);
  });

  it('keeps missed days before toDay', () => {
    const next = reset(state({ missedDays: [1, 3] }), 3, ['w3', 'w4']);
    expect(next.missedDays).toEqual([1]);
  });

  it('sets the current day, clears the lock and completion, dates it today', () => {
    const next = reset(state({ completedAt: NOW }), 3, ['w3', 'w4']);
    expect(next.currentDay).toBe(3);
    expect(next.currentSince).toBe(TODAY);
    expect(next.lockedUntil).toBeNull();
    expect(next.completedAt).toBeNull();
    expect(next.startLocalDate).toBe('2026-03-01');
  });

  it('can reset a finished program', () => {
    const done = state({
      currentDay: 7,
      completedDays: [1, 2, 3, 4, 5, 6],
      completedAt: NOW,
      completedWorkoutIds: ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
    });
    const next = reset(done, 6, ['w6']);
    expect(next.currentDay).toBe(6);
    expect(next.completedDays).toEqual([1, 2, 3, 4, 5]);
    expect(next.completedAt).toBeNull();
  });

  it('logs in resets, not in skips, and appends to earlier entries', () => {
    const first = reset(state(), 4, ['w4'], 'ill');
    expect(first.skips).toEqual(state().skips);
    expect(first.resets).toEqual([{ fromDay: 5, toDay: 4, at: NOW, by: 'coach1', reason: 'ill' }]);
    const second = reset({ ...first, currentDay: 6 }, 5, ['w5']);
    expect(second.resets).toHaveLength(2);
    expect(second.resets?.[1]).toEqual({ fromDay: 6, toDay: 5, at: NOW, by: 'coach1' });
    expect(second.resets?.[1]).not.toHaveProperty('reason');
  });

  it('does not mutate its input', () => {
    const input = state();
    const snapshot = structuredClone(input);
    reset(input, 1, ['w1', 'w2', 'w3', 'w4']);
    expect(input).toEqual(snapshot);
  });

  it('rejects toDay out of range', () => {
    const run = (toDay: number) => applyReset(state(), { toDay }, context([]));
    expect(run(0)).toEqual({ ok: false, message: 'toDay must be at least 1' });
    expect(run(-2)).toEqual({ ok: false, message: 'toDay must be at least 1' });
    expect(run(5)).toEqual({ ok: false, message: 'toDay must be less than the current day' });
    expect(run(9)).toEqual({ ok: false, message: 'toDay must be less than the current day' });
  });
});

describe('validateResetDay', () => {
  it('accepts 1 .. currentDay - 1 only', () => {
    expect(validateResetDay(5, 1)).toBeNull();
    expect(validateResetDay(5, 4)).toBeNull();
    expect(validateResetDay(5, 5)).not.toBeNull();
    expect(validateResetDay(1, 1)).not.toBeNull();
  });
});

describe('parseSkipBody as the reset body', () => {
  it('requires an integer toDay and a reason of at most 200 characters', () => {
    expect(parseSkipBody({ toDay: 3 })).toEqual({ ok: true, skip: { toDay: 3 } });
    expect(parseSkipBody({ toDay: 3, reason: ' x ' })).toEqual({ ok: true, skip: { toDay: 3, reason: 'x' } });
    expect(parseSkipBody({ toDay: '3' }).ok).toBe(false);
    expect(parseSkipBody({ toDay: 2.5 }).ok).toBe(false);
    expect(parseSkipBody({ toDay: 3, reason: 'a'.repeat(201) }).ok).toBe(false);
    expect(parseSkipBody({ toDay: 3, reason: 'a'.repeat(200) }).ok).toBe(true);
  });
});

describe('write budget', () => {
  it('counts the fixed writes, deletes and workout updates', () => {
    expect(resetWriteCount(0, 0)).toBe(3);
    expect(resetWriteCount(4, 4)).toBe(11);
  });

  it('allows up to MAX_RESET_WRITES writes', () => {
    const results = (MAX_RESET_WRITES - 3) / 2;
    expect(Number.isInteger(results)).toBe(false);
    expect(resetWriteCount(Math.floor(results), Math.floor(results))).toBeLessThanOrEqual(MAX_RESET_WRITES);
    expect(resetWriteCount(Math.ceil(results), Math.ceil(results))).toBeGreaterThan(MAX_RESET_WRITES);
  });
});

describe('self-heal after a reset', () => {
  const results: Record<number, StoredResult> = {
    2: { workoutId: 'w2', localDate: '2026-03-06', submittedAt: new Date('2026-03-06T08:00:00Z') },
    3: { workoutId: 'w3', localDate: '2026-03-07', submittedAt: new Date('2026-03-07T08:00:00Z') },
  };
  const heal = (current: ProgressState, available: Record<number, StoredResult>) =>
    healFromResults(current, ctx, TODAY, NOW, async (day) => available[day] ?? null);

  it('does not resurrect reset days once their result docs are deleted', async () => {
    const next = reset(state({ currentDay: 4, completedDays: [1, 2, 3] }), 2, ['w2', 'w3', 'w4', 'w5', 'w6']);
    const healed = await heal(next, {});
    expect(healed.healed).toBe(false);
    expect(healed.state.currentDay).toBe(2);
    expect(healed.state.completedDays).toEqual([1]);
  });

  it('would resurrect them if the result docs were left behind (why they are deleted)', async () => {
    const next = reset(state({ currentDay: 4, completedDays: [1, 2, 3] }), 2, ['w2', 'w3', 'w4', 'w5', 'w6']);
    const healed = await heal(next, results);
    expect(healed.healed).toBe(true);
    expect(healed.state.completedDays).toEqual(expect.arrayContaining([2, 3]));
  });
});

describe('persistence of resets', () => {
  const at = new Date('2026-03-10T10:00:00.123Z');

  it('stores resets on the member doc and not in the user-doc copy', () => {
    const next = reset(state(), 3, ['w3', 'w4'], 'ill');
    const stored = progressStateToMember(next);
    expect(stored.resets).toHaveLength(1);
    expect(stored.resets?.[0].at).toBeInstanceOf(Timestamp);
    expect(stored.resets?.[0]).toMatchObject({ fromDay: 5, toDay: 3, by: 'coach1', reason: 'ill' });
    expect(stored.skips).toHaveLength(1);
    expect(toUserProgress(next)).not.toHaveProperty('resets');
    expect(Object.keys(toUserProgress(next)).sort()).toEqual(Object.keys(toUserProgress(state())).sort());
  });

  it('writes no resets field for a member who was never reset', () => {
    expect(progressStateToMember(state())).not.toHaveProperty('resets');
    expect(progressStateToMember(state({ resets: [] }))).not.toHaveProperty('resets');
  });

  it('round-trips through the stored form and omits a missing reason', () => {
    const next = reset(state({ resets: [{ fromDay: 3, toDay: 2, at, by: 'c0' }] }), 3, ['w3', 'w4'], 'again');
    const back = memberToProgressState(progressStateToMember(next));
    expect(back.resets).toEqual(next.resets);
    expect(back.resets?.[0]).not.toHaveProperty('reason');
  });
});

describe('parseResetBody', () => {
  it('defaults dryRun to false and keeps the skip body rules', () => {
    expect(parseResetBody({ toDay: 3 })).toEqual({ ok: true, reset: { toDay: 3, dryRun: false } });
    expect(parseResetBody({ toDay: 3, dryRun: null })).toEqual({ ok: true, reset: { toDay: 3, dryRun: false } });
    expect(parseResetBody({ toDay: 3, reason: 'x', dryRun: true })).toEqual({
      ok: true,
      reset: { toDay: 3, reason: 'x', dryRun: true },
    });
    expect(parseResetBody({ toDay: '3' }).ok).toBe(false);
  });

  it('rejects a non-boolean dryRun', () => {
    for (const dryRun of ['true', 1, 0, {}, []]) {
      expect(parseResetBody({ toDay: 3, dryRun })).toEqual({ ok: false, message: 'dryRun must be a boolean' });
    }
  });
});
