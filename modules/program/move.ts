/**
 * Pure decision for a coach's forward move of a member. It is the athlete's
 * skip (applySkip, same validation and effect) with the log entry marked
 * `by: 'coach'`. The athlete's once-per-day lock does not block it. No Firebase,
 * no clock reads. See docs/plans/release-1.1.1.md and API_ENDPOINTS_SPEC.md
 * (Move Member Forward).
 */
import type { ProgramContext, ProgressState } from './progress';
import { parseResetBody, type ResetRequest } from './reset';
import { evaluateSkip, type FindResults, type SkipDecision } from './skip';

/** Same body as the reset: toDay, optional reason, optional boolean dryRun. */
export type MoveRequest = ResetRequest;
export type MoveBodyResult = { ok: true; move: MoveRequest } | { ok: false; message: string };

export function parseMoveBody(body: unknown): MoveBodyResult {
  const parsed = parseResetBody(body);
  return parsed.ok ? { ok: true, move: parsed.reset } : parsed;
}

/** What a move would do to the days passed over, for the dry-run review. */
export interface MoveCounts {
  fromDay: number;
  toDay: number;
  /** Workout days that become missed. */
  missedDays: number;
  /** Rest/gap days that complete as rest. */
  restDaysCompleted: number;
  /** Days passed over that are (or become, from an existing result) completed. */
  alreadyCompleted: number;
}

/**
 * `state` is the loaded (already healed) progress. Evaluated exactly like an
 * athlete skip; the new log entry gets `by: 'coach'`.
 */
export async function evaluateCoachMove(input: {
  state: ProgressState;
  ctx: ProgramContext;
  move: { toDay: number; reason?: string };
  today: string;
  now: Date;
  findResults: FindResults;
}): Promise<SkipDecision> {
  const { move, ...rest } = input;
  const decision = await evaluateSkip({ ...rest, skip: move });
  if (!decision.ok) return decision;
  const skips = decision.state.skips.map((skip) => ({ ...skip }));
  skips[skips.length - 1].by = 'coach';
  return { ok: true, state: { ...decision.state, skips } };
}

/** Counts for the days in [fromDay, toDay - 1], from the state before and after the move. */
export function countMove(before: ProgressState, after: ProgressState): MoveCounts {
  const { fromDay, toDay } = after.skips[after.skips.length - 1];
  const inRange = (day: number): boolean => day >= fromDay && day < toDay;
  const wasMissed = new Set(before.missedDays);
  const wasRest = new Set(before.restDays);
  const missedDays = after.missedDays.filter((day) => inRange(day) && !wasMissed.has(day)).length;
  const restDaysCompleted = after.restDays.filter((day) => inRange(day) && !wasRest.has(day)).length;
  return {
    fromDay,
    toDay,
    missedDays,
    restDaysCompleted,
    alreadyCompleted: toDay - fromDay - missedDays - restDaysCompleted,
  };
}
