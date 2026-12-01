import { describe, expect, it } from 'vitest';
import { currentStreakOf, withCurrentStreak } from './streak.rules';

const lastWorkoutDate = new Date('2026-03-02T00:00:00Z'); // a Monday
const stats = { currentStreak: 5, lastWorkoutDate };
const at = (iso: string) => currentStreakOf(stats, 'Africa/Cairo', new Date(iso));

describe('currentStreakOf', () => {
  it('keeps the streak through two rest days and the day after them', () => {
    expect(at('2026-03-03T12:00:00Z')).toBe(5);
    expect(at('2026-03-04T12:00:00Z')).toBe(5);
    expect(at('2026-03-05T12:00:00Z')).toBe(5);
  });

  it('resets once the day after the two rest days has ended', () => {
    // Cairo is UTC+2: 21:59 UTC is still Thursday, 22:00 UTC is Friday.
    expect(at('2026-03-05T21:59:00Z')).toBe(5);
    expect(at('2026-03-05T22:00:00Z')).toBe(0);
    expect(at('2026-03-20T12:00:00Z')).toBe(0);
  });

  it('counts days in the athlete timezone', () => {
    const now = new Date('2026-03-06T02:00:00Z'); // still Thursday in New York
    const workout = { currentStreak: 5, lastWorkoutDate: new Date('2026-03-02T17:00:00Z') };
    expect(currentStreakOf(workout, 'America/New_York', now)).toBe(5);
    expect(currentStreakOf(workout, 'Africa/Cairo', now)).toBe(0);
  });

  it('accepts a Firestore timestamp', () => {
    const stored = { currentStreak: 1, lastWorkoutDate: { toDate: () => lastWorkoutDate } };
    expect(currentStreakOf(stored, null, new Date('2026-03-10T12:00:00Z'))).toBe(0);
  });

  it('returns the stored value when there is no workout date', () => {
    expect(currentStreakOf({ currentStreak: 3, lastWorkoutDate: null }, null)).toBe(3);
    expect(currentStreakOf(undefined, null)).toBe(0);
  });
});

describe('withCurrentStreak', () => {
  it('does not change the stored object or the other fields', () => {
    const stored = { currentStreak: 4, longestStreak: 9, lastWorkoutDate: new Date('2020-01-01') };
    expect(withCurrentStreak(stored, null)).toEqual({ ...stored, currentStreak: 0 });
    expect(stored.currentStreak).toBe(4);
  });
});
