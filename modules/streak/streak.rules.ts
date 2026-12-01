// Streak rules. Keep MAX_REST_DAYS in step with functions/src/index.ts, which is
// a separate package.

/** Days in a row an athlete may skip without losing the streak. */
export const MAX_REST_DAYS = 2;

/** Largest gap in days between two workouts that still continues the streak. */
export const MAX_GAP_DAYS = MAX_REST_DAYS + 1;

export const DEFAULT_TIMEZONE = "Africa/Cairo";

/** Firestore returns a Timestamp; code that has just set the value holds a Date. */
type StoredDate = Date | { toDate(): Date };

export interface StreakFields {
  currentStreak?: number;
  lastWorkoutDate?: StoredDate | null;
}

/** Calendar day of an instant in a timezone, as a day number. */
function localDayNumber(date: Date, timezone: string): number {
  const local = new Date(date.toLocaleString("en-US", { timeZone: timezone }));
  return Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()) / 86_400_000;
}

/**
 * The streak as of `now`. The stored value is only rewritten by a workout or the
 * nightly job, so it can be out of date: once more than MAX_GAP_DAYS have passed
 * since the last workout the streak is 0.
 */
export function currentStreakOf(
  stats: StreakFields | null | undefined,
  timezone: string | null | undefined,
  now: Date = new Date(),
): number {
  const streak = stats?.currentStreak ?? 0;
  const last = stats?.lastWorkoutDate;
  if (!streak || !last) return streak;

  const zone = timezone || DEFAULT_TIMEZONE;
  const lastDate = last instanceof Date ? last : last.toDate();
  const gap = localDayNumber(now, zone) - localDayNumber(lastDate, zone);
  return gap > MAX_GAP_DAYS ? 0 : streak;
}

/** A copy of the stats with `currentStreak` as of now, for API responses. */
export function withCurrentStreak<T extends StreakFields>(
  stats: T,
  timezone: string | null | undefined,
): T {
  if (!stats) return stats;
  return { ...stats, currentStreak: currentStreakOf(stats, timezone) };
}
