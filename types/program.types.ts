import type { Timestamp } from 'firebase-admin/firestore';
import { WODData, ResultData, PRDetail } from './workout.types';
import { VideoLibraryEntry } from './user.types';

export interface ProgramData {
  id?: string;
  name: string;
  description?: string | null;
  durationDays: number;
  createdBy: string;
  adminIds: string[];   // includes createdBy
  joinCode: string;
  createdAt: Date;
  /** Internal cache, never returned by the API. Absent means unknown. */
  workoutDays?: ProgramWorkoutDays;
  /**
   * Internal, never returned by the API. Set once anyone joins and never unset.
   * Absent on older programs: check members and formerMembers.
   */
  hasHadMembers?: boolean;
  /**
   * Internal, never returned by the API. Raised in the same transaction as every
   * workout create, move and delete.
   */
  workoutsRevision?: number;
}

/** Day number (string key) -> instant that day's workout was added. */
export type ProgramWorkoutDays = Record<string, Timestamp>;

export interface ProgramWorkoutData {
  id?: string;
  programId?: string;
  dayNumber: number;              // 1-based, unique per program. week = ceil(dayNumber/7)
  title?: string | null;
  createdBy: string;
  wodType: "structured" | "raw";
  wods: WODData[];
  notes?: string | null;
  createdAt: Date;
  submittedBy?: string[];         // userIds who have submitted results for this day
  referenceLinks?: VideoLibraryEntry[];
}

export interface StoredSkipRecord {
  fromDay: number;
  toDay: number;
  at: Timestamp;
  reason?: string;
  /** 'coach' on a coach forward move; absent on athlete skips. */
  by?: 'coach';
}

/** A coach's backward reset of a member, logged on the member doc only. */
export interface StoredResetRecord {
  fromDay: number;
  toDay: number;
  at: Timestamp;
  /** Uid of the coach who did it. */
  by: string;
  reason?: string;
}

/**
 * Progress fields as stored on the member doc. All absent for members who joined
 * before progress was stored. Dates are 'YYYY-MM-DD' in the member's timezone.
 */
export interface ProgramMemberProgressFields {
  currentDay?: number;
  currentSince?: string;
  lockedUntil?: string | null;
  startLocalDate?: string;
  completedDays?: number[];
  restDays?: number[];
  completedOn?: Record<string, string>;
  completedWorkoutIds?: string[];
  missedDays?: number[];
  skips?: StoredSkipRecord[];
  resets?: StoredResetRecord[];
  completedAt?: Timestamp | null;
}

export interface ProgramMemberData extends ProgramMemberProgressFields {
  userId: string;
  startDate: Date;                // athlete-chosen day-1 date
  joinedAt?: Date;
}

/** programs/{programId}/formerMembers/{userId}: a member who left or was removed. */
export interface FormerProgramMemberData {
  userId: string;
  archivedAt: Date;
  /** False when no progress could be resolved; `member` is then the stored doc as it was. */
  resolved: boolean;
  /** The member doc as it was, with the progress resolved at leave time. */
  member: Record<string, unknown>;
}

export interface ProgramWorkoutResultData {
  userId: string;
  userName: string;
  userProfilePictureUrl?: string | null;
  submittedAt: Date;
  results: ResultData[];
  comment?: string | null;
  prDetails?: PRDetail[];
}
