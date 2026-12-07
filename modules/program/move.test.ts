import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { type ProgramContext, type ProgressState, type StoredResult } from './progress';
import { memberToProgressState, progressStateToMember, toUserProgress } from './progressMapping';
import { countMove, evaluateCoachMove, parseMoveBody } from './move';

const TODAY = '2026-03-10';
const NOW = new Date('2026-03-10T10:00:00.000Z');
/** 8 days; day 3 is a rest day. */
const ctx: ProgramContext = {
  durationDays: 8,
  workoutAddedOn: Object.fromEntries([1, 2, 4, 5, 6, 7, 8].map((day) => [day, '2026-03-01'])),
};

function state(overrides: Partial<ProgressState> = {}): ProgressState {
  return {
    currentDay: 2,
    currentSince: TODAY,
    lockedUntil: null,
    startLocalDate: '2026-03-01',
    completedDays: [1],
    restDays: [],
    completedOn: { '1': '2026-03-05' },
    completedWorkoutIds: ['w1'],
    missedDays: [],
    skips: [],
    completedAt: null,
    ...overrides,
  };
}

const none = async () => new Map<number, StoredResult>();

function move(
  current: ProgressState,
  toDay: number,
  findResults: (from: number, to: number) => Promise<ReadonlyMap<number, StoredResult>> = none,
  reason?: string,
) {
  return evaluateCoachMove({
    state: current,
    ctx,
    move: { toDay, ...(reason ? { reason } : {}) },
    today: TODAY,
    now: NOW,
    findResults,
  });
}

async function moved(current: ProgressState, toDay: number, reason?: string): Promise<ProgressState> {
  const decision = await move(current, toDay, none, reason);
  if (!decision.ok) throw new Error(JSON.stringify(decision.rejection));
  return decision.state;
}

describe('evaluateCoachMove', () => {
  it('marks passed workout days missed and rest days completed, like an athlete skip', async () => {
    const next = await moved(state(), 5);
    expect(next.missedDays).toEqual([2, 4]);
    expect(next.restDays).toEqual([3]);
    expect(next.completedDays).toEqual([1, 3]);
    expect(next.currentDay).toBe(5);
  });

  it('logs the entry in skips with by coach and the reason', async () => {
    const next = await moved(state(), 5, 'offline');
    expect(next.skips).toEqual([{ fromDay: 2, toDay: 5, at: NOW, reason: 'offline', by: 'coach' }]);
    expect(next.resets).toBeUndefined();
  });

  it('keeps earlier entries unchanged (no by on athlete skips)', async () => {
    const earlier = { fromDay: 1, toDay: 2, at: new Date('2026-03-06T00:00:00Z') };
    const next = await moved(state({ skips: [earlier] }), 4);
    expect(next.skips[0]).toEqual(earlier);
    expect(next.skips[0]).not.toHaveProperty('by');
    expect(next.skips[1].by).toBe('coach');
  });

  it('works while the athlete is locked and keeps the lock on the landing day', async () => {
    const locked = state({ lockedUntil: '2026-03-11', currentSince: '2026-03-11' });
    const next = await moved(locked, 6);
    expect(next.currentDay).toBe(6);
    expect(next.lockedUntil).toBe('2026-03-11');
    expect(next.currentSince).toBe('2026-03-11');
  });

  it('makes the landing day available at once when the athlete is not locked', async () => {
    const next = await moved(state(), 6);
    expect(next.lockedUntil).toBeNull();
    expect(next.currentSince).toBe(TODAY);
  });

  it('completes passed days that already have a result instead of missing them', async () => {
    const result: StoredResult = { workoutId: 'w4', localDate: '2026-03-08', submittedAt: new Date('2026-03-08T09:00:00Z') };
    const decision = await move(state(), 6, async (from, to) =>
      from <= 4 && to >= 4 ? new Map([[4, result]]) : new Map(),
    );
    if (!decision.ok) throw new Error('expected success');
    expect(decision.state.missedDays).toEqual([2, 5]);
    expect(decision.state.completedDays).toEqual([1, 3, 4]);
    expect(decision.state.completedOn['4']).toBe('2026-03-08');
    expect(decision.state.completedWorkoutIds).toContain('w4');
  });

  it('rejects like an athlete skip', async () => {
    const reject = async (current: ProgressState, toDay: number) => {
      const decision = await move(current, toDay);
      if (decision.ok) throw new Error('expected rejection');
      return decision.rejection;
    };
    expect(await reject(state(), 2)).toEqual({ status: 'invalid', message: 'toDay must be greater than the current day' });
    expect(await reject(state(), 1)).toEqual({ status: 'invalid', message: 'toDay must be greater than the current day' });
    expect(await reject(state(), 9)).toEqual({ status: 'invalid', message: 'toDay cannot be greater than durationDays' });
    expect(await reject(state({ currentDay: 9, completedAt: NOW }), 9)).toEqual({
      status: 'invalid',
      message: 'Program is already complete',
    });
    expect(await reject(state({ startLocalDate: '2026-03-20', currentSince: '2026-03-20' }), 5)).toMatchObject({
      status: 'not_started',
      code: 'NOT_STARTED',
    });
  });

  it('does not mutate its input', async () => {
    const input = state();
    const snapshot = structuredClone(input);
    await moved(input, 7);
    expect(input).toEqual(snapshot);
  });
});

describe('countMove', () => {
  it('counts missed, rest and already completed days; they add up to the days passed', async () => {
    const before = state({ completedDays: [1, 2], currentDay: 4, completedOn: { '1': 'x', '2': 'y' } });
    const after = await moved(before, 8);
    // days 4-7 passed over: 4,5,6,7 all workout days
    expect(countMove(before, after)).toEqual({ fromDay: 4, toDay: 8, missedDays: 4, restDaysCompleted: 0, alreadyCompleted: 0 });

    const start = state();
    const next = await moved(start, 6);
    // days 2-5: 2,4,5 missed; 3 rest
    expect(countMove(start, next)).toEqual({ fromDay: 2, toDay: 6, missedDays: 3, restDaysCompleted: 1, alreadyCompleted: 0 });
  });

  it('counts a day completed ahead of the current one as already completed', async () => {
    const before = state({ completedDays: [1, 5], completedOn: { '1': 'a', '5': 'b' } });
    const after = await moved(before, 7);
    // days 2-6: 2,4,6 missed, 3 rest, 5 already completed
    expect(countMove(before, after)).toEqual({ fromDay: 2, toDay: 7, missedDays: 3, restDaysCompleted: 1, alreadyCompleted: 1 });
  });
});

describe('parseMoveBody', () => {
  it('accepts toDay, reason and dryRun', () => {
    expect(parseMoveBody({ toDay: 4, reason: ' x ', dryRun: true })).toEqual({
      ok: true,
      move: { toDay: 4, reason: 'x', dryRun: true },
    });
    expect(parseMoveBody({ toDay: 4 })).toEqual({ ok: true, move: { toDay: 4, dryRun: false } });
  });

  it('refuses bad types and a reason over 200 characters', () => {
    expect(parseMoveBody({ toDay: '4' }).ok).toBe(false);
    expect(parseMoveBody({ toDay: 4.5 }).ok).toBe(false);
    expect(parseMoveBody({ toDay: 4, reason: 'a'.repeat(201) }).ok).toBe(false);
    expect(parseMoveBody({ toDay: 4, dryRun: 'yes' })).toEqual({ ok: false, message: 'dryRun must be a boolean' });
  });
});

describe('progress mapping of by', () => {
  it('persists by: coach on the member doc and reads it back; leaves it out of the user copy', async () => {
    const next = await moved(state(), 5, 'r');
    const stored = progressStateToMember(next);
    expect(stored.skips[0].by).toBe('coach');
    const back = memberToProgressState({ ...stored, skips: stored.skips });
    expect(back.skips[0].by).toBe('coach');
    expect(toUserProgress(next)).not.toHaveProperty('skips');
  });

  it('does not add by to athlete skips and ignores other stored values', () => {
    const at = Timestamp.fromDate(NOW);
    const stored = progressStateToMember(state());
    const read = memberToProgressState({
      ...stored,
      skips: [{ fromDay: 1, toDay: 2, at }, { fromDay: 2, toDay: 3, at, by: 'other' as unknown as 'coach' }],
    });
    expect(read.skips[0]).not.toHaveProperty('by');
    expect(read.skips[1]).not.toHaveProperty('by');
  });
});
