/**
 * Pure decision for a coach's backward reset of a member: the progress to
 * persist, plus the write budget. No Firebase, no clock reads. The request body
 * is validated by parseSkipBody (same shape: toDay and an optional reason).
 * See docs/plans/release-1.1.1.md and API_ENDPOINTS_SPEC.md (Reset Member Progress).
 */
import type { ProgressState, ResetRecord } from './progress';
import { parseSkipBody, type SkipRequest } from './skip';

/** Most Firestore writes one reset may do (the transaction limit is 500). */
export const MAX_RESET_WRITES = 450;

/** Member doc, user doc and the program's workout-days cache. */
const FIXED_WRITES = 3;

export interface ResetRequest extends SkipRequest {
  /** Validate and count only; write nothing. */
  dryRun: boolean;
}

export type ResetBodyResult = { ok: true; reset: ResetRequest } | { ok: false; message: string };

/** The skip body (toDay, reason) plus an optional boolean `dryRun`; `null` counts as absent. */
export function parseResetBody(body: unknown): ResetBodyResult {
  const parsed = parseSkipBody(body);
  if (!parsed.ok) return parsed;
  const dryRun = typeof body === 'object' && body !== null ? (body as { dryRun?: unknown }).dryRun : undefined;
  if (dryRun !== undefined && dryRun !== null && typeof dryRun !== 'boolean') {
    return { ok: false, message: 'dryRun must be a boolean' };
  }
  return { ok: true, reset: { ...parsed.skip, dryRun: dryRun === true } };
}

export type ResetDecision = { ok: true; state: ProgressState } | { ok: false; message: string };

/** The range check; needs only the loaded progress, so it runs before any workout is read. */
export function validateResetDay(currentDay: number, toDay: number): string | null {
  if (toDay < 1) return 'toDay must be at least 1';
  if (toDay >= currentDay) return 'toDay must be less than the current day';
  return null;
}

/**
 * Writes needed for a reset: the fixed ones, one delete per result doc and one
 * update per workout that lists the member in submittedBy.
 */
export function resetWriteCount(deletedResults: number, updatedWorkouts: number): number {
  return FIXED_WRITES + deletedResults + updatedWorkouts;
}

/**
 * Days >= toDay return to a fresh state; earlier days are untouched. The lock is
 * cleared and the day becomes current today. `workoutIdsOnResetDays` are the
 * workouts on days >= toDay (their ids leave completedWorkoutIds). The log entry
 * goes to `resets`, never to `skips`.
 */
export function applyReset(
  state: ProgressState,
  request: { toDay: number; reason?: string },
  context: { today: string; now: Date; by: string; workoutIdsOnResetDays: ReadonlySet<string> },
): ResetDecision {
  const { toDay, reason } = request;
  const invalid = validateResetDay(state.currentDay, toDay);
  if (invalid) return { ok: false, message: invalid };

  const { today, now, by, workoutIdsOnResetDays } = context;
  const before = (day: number): boolean => day < toDay;
  const entry: ResetRecord = {
    fromDay: state.currentDay,
    toDay,
    at: now,
    by,
    ...(reason ? { reason } : {}),
  };
  return {
    ok: true,
    state: {
      ...state,
      currentDay: toDay,
      currentSince: today,
      lockedUntil: null,
      completedDays: state.completedDays.filter(before),
      restDays: state.restDays.filter(before),
      missedDays: state.missedDays.filter(before),
      completedOn: Object.fromEntries(
        Object.entries(state.completedOn).filter(([day]) => before(Number(day))),
      ),
      completedWorkoutIds: state.completedWorkoutIds.filter((id) => !workoutIdsOnResetDays.has(id)),
      skips: state.skips.map((skip) => ({ ...skip })),
      resets: [...(state.resets ?? []), entry],
      completedAt: null,
    },
  };
}
