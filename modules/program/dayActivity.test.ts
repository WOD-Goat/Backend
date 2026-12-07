import { describe, expect, it } from 'vitest';
import type { ProgressView } from './progress';
import { countDayActivity, type MemberActivity } from './dayActivity';

function member(progress: Partial<ProgressView>, notStarted = false): MemberActivity {
  return {
    notStarted,
    progress: {
      currentDayNumber: 1,
      isComplete: false,
      isRestDay: false,
      completedDays: [],
      restDays: [],
      missedDays: [],
      nextUnlockAt: null,
      progressPct: 0,
      followThroughPct: null,
      missedCount: 0,
      ...progress,
    },
  };
}

describe('countDayActivity', () => {
  it('returns nothing without members', () => {
    expect(countDayActivity([])).toEqual([]);
  });

  it('counts current, completed and missed per day, in day order', () => {
    const days = countDayActivity([
      member({ currentDayNumber: 3, completedDays: [1], missedDays: [2] }),
      member({ currentDayNumber: 2, completedDays: [1] }),
    ]);
    expect(days).toEqual([
      { dayNumber: 1, current: 0, completed: 2, missed: 0 },
      { dayNumber: 2, current: 1, completed: 0, missed: 1 },
      { dayNumber: 3, current: 1, completed: 0, missed: 0 },
    ]);
  });

  it('does not count a day passed as rest as completed', () => {
    expect(countDayActivity([member({ currentDayNumber: 3, completedDays: [1, 2], restDays: [2] })])).toEqual([
      { dayNumber: 1, current: 0, completed: 1, missed: 0 },
      { dayNumber: 3, current: 1, completed: 0, missed: 0 },
    ]);
  });

  it('puts a member who has not started on no day', () => {
    expect(countDayActivity([member({}, true)])).toEqual([]);
  });

  it('puts a finished member on no current day', () => {
    expect(countDayActivity([member({ currentDayNumber: 2, isComplete: true, completedDays: [1] })])).toEqual([
      { dayNumber: 1, current: 0, completed: 1, missed: 0 },
    ]);
  });
});
