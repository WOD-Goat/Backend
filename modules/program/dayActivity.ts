/**
 * How many members each program day affects, for the coach's editor. Pure: the
 * progress comes from the same reads as the roster.
 */
import type { ProgressView } from './progress';

export interface MemberActivity {
  progress: ProgressView;
  /** The member's start date is still ahead, so they are on no day yet. */
  notStarted: boolean;
}

export interface DayActivity {
  dayNumber: number;
  /** Members whose current day this is. */
  current: number;
  /** Members who completed its workout (days passed as rest are not counted). */
  completed: number;
  /** Members who passed it without completing it. */
  missed: number;
}

/** Days with at least one member, by dayNumber ascending. */
export function countDayActivity(members: readonly MemberActivity[]): DayActivity[] {
  const days = new Map<number, DayActivity>();
  const day = (dayNumber: number): DayActivity => {
    let found = days.get(dayNumber);
    if (!found) {
      found = { dayNumber, current: 0, completed: 0, missed: 0 };
      days.set(dayNumber, found);
    }
    return found;
  };

  for (const { progress, notStarted } of members) {
    const rest = new Set(progress.restDays);
    for (const n of progress.completedDays) if (!rest.has(n)) day(n).completed += 1;
    for (const n of progress.missedDays) day(n).missed += 1;
    if (!notStarted && !progress.isComplete) day(progress.currentDayNumber).current += 1;
  }

  return Array.from(days.values()).sort((a, b) => a.dayNumber - b.dayNumber);
}
