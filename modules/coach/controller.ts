import { Response } from 'express';
import Group, { GroupMember } from '../group/model';
import Program, { ProgramMember } from '../program/model';
import { AuthenticatedRequest } from '../../middleware/auth';
import { firestore } from '../../config/firebase';
import AssignedWorkout from '../workout/model';
import { VideoLibraryEntry } from '../../types/user.types';
import { currentStreakOf } from '../streak/streak.rules';

class CoachController {
    /**
     * Coach's full athlete roster, merged across groups and programs so a member
     * is never tracked differently — or duplicated — depending on which one they're in.
     */
    static async getCoachMembers(req: AuthenticatedRequest, res: Response) {
        try {
            const coachUid = req.user!.uid;

            const [groups, programs] = await Promise.all([
                Group.getAllByCreator(coachUid),
                Program.getByAdmin(coachUid),
            ]);

            if (groups.length === 0 && programs.length === 0) {
                return res.status(200).json({ success: true, data: [] });
            }

            // Build member → groups map, excluding the coach themselves
            const memberGroupMap = new Map<string, { id: string; name: string }[]>();
            for (const group of groups) {
                for (const uid of group.memberIds) {
                    if (uid === coachUid) continue;
                    if (!memberGroupMap.has(uid)) {
                        memberGroupMap.set(uid, []);
                    }
                    memberGroupMap.get(uid)!.push({ id: group.id, name: group.name });
                }
            }

            // Build member → programs map the same way (roster lives in a subcollection,
            // so each program needs its own fetch rather than a denormalized array)
            const memberProgramMap = new Map<string, { id: string; name: string }[]>();
            const programRosters = await Promise.all(
                programs.map(program => ProgramMember.getAllPage(program.id, 1000))
            );
            programs.forEach((program, i) => {
                for (const member of programRosters[i].members) {
                    if (member.userId === coachUid) continue;
                    if (!memberProgramMap.has(member.userId)) {
                        memberProgramMap.set(member.userId, []);
                    }
                    memberProgramMap.get(member.userId)!.push({ id: program.id, name: program.name });
                }
            });

            const uniqueUids = [...new Set([...memberGroupMap.keys(), ...memberProgramMap.keys()])];

            if (uniqueUids.length === 0) {
                return res.status(200).json({ success: true, data: [] });
            }

            // Fetch user profiles and all group-member subscription docs in parallel
            // (programs have no subscription concept, so only groups contribute here)
            const [userDocs, memberDocs] = await Promise.all([
                Promise.all(uniqueUids.map(uid => firestore.collection('users').doc(uid).get())),
                Promise.all(
                    uniqueUids.flatMap(uid =>
                        (memberGroupMap.get(uid) ?? []).map(g =>
                            GroupMember.get(g.id, uid).then(data => ({ uid, groupId: g.id, data }))
                        )
                    )
                )
            ]);

            // Pick the subscription with the latest dueDate per member
            const subscriptionByUid = new Map<string, { dueDate: string; suspended: boolean } | null>();
            for (const { uid, data } of memberDocs) {
                if (!data?.subscription) continue;
                const existing = subscriptionByUid.get(uid);
                const candidateDue = data.subscription.dueDate.getTime();
                const existingDue = existing ? new Date(existing.dueDate).getTime() : -Infinity;
                if (candidateDue > existingDue) {
                    subscriptionByUid.set(uid, {
                        dueDate: data.subscription.dueDate.toISOString(),
                        suspended: data.subscription.suspended,
                    });
                }
            }

            const members = userDocs
                .filter(doc => doc.exists)
                .map(doc => {
                    const uid = doc.id;
                    const data = doc.data()!;
                    return {
                        uid,
                        name: data.name || null,
                        nickname: data.nickname || null,
                        profilePictureUrl: data.profilePictureUrl || null,
                        isAdminSomewhere: groups.some(g => g.createdBy === uid) || programs.some(p => p.adminIds.includes(uid)),
                        groups: memberGroupMap.get(uid) || [],
                        programs: memberProgramMap.get(uid) || [],
                        subscription: subscriptionByUid.get(uid) ?? null,
                        currentStreak: currentStreakOf(data.statsSummary, data.timezone),
                    };
                })
                .sort((a, b) => {
                    const nameA = (a.name || a.nickname || '').toLowerCase();
                    const nameB = (b.name || b.nickname || '').toLowerCase();
                    return nameA.localeCompare(nameB);
                });

            return res.status(200).json({ success: true, data: members });
        } catch (error: any) {
            console.error('Error in getCoachMembers:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to fetch coach members',
                error: error.message
            });
        }
    }

    static async getCoachMemberWorkouts(req: AuthenticatedRequest, res: Response) {
        try {
            const coachUid = req.user!.uid;
            const { memberId } = req.params;
            const pageSize = req.query.limit ? parseInt(req.query.limit as string) : 20;
            const cursor = req.query.cursor ? new Date(req.query.cursor as string) : undefined;

            if (pageSize <= 0 || pageSize > 100) {
                return res.status(400).json({ success: false, message: 'limit must be between 1 and 100' });
            }
            if (cursor && isNaN(cursor.getTime())) {
                return res.status(400).json({ success: false, message: 'Invalid cursor date format' });
            }

            const groups = await Group.getAllByCreator(coachUid);
            const isMember = groups.some(g => g.memberIds.includes(memberId));
            if (!isMember) {
                return res.status(403).json({ success: false, message: 'Member not in any of your groups' });
            }

            const startOfToday = new Date();
            startOfToday.setHours(0, 0, 0, 0);

            const workouts = await AssignedWorkout.getAllByUserId(memberId, pageSize, cursor, startOfToday, undefined, 'desc');
            const nextCursor = workouts.length === pageSize ? workouts[workouts.length - 1].scheduledFor : null;

            return res.status(200).json({ success: true, count: workouts.length, data: workouts, nextCursor });
        } catch (error: any) {
            console.error('Error in getCoachMemberWorkouts:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to fetch member workouts',
                error: error.message
            });
        }
    }

    // ── Video Library ────────────────────────────────────────────────────────

    static async getVideoLibrary(req: AuthenticatedRequest, res: Response) {
        try {
            const uid = req.user!.uid;
            const doc = await firestore.collection('users').doc(uid).get();
            const library: VideoLibraryEntry[] = doc.data()?.videoLibrary ?? [];
            return res.status(200).json({ success: true, data: library });
        } catch (error: any) {
            console.error('Error in getVideoLibrary:', error);
            return res.status(500).json({ success: false, message: 'Failed to fetch video library' });
        }
    }

    static async addVideoLibraryEntry(req: AuthenticatedRequest, res: Response) {
        try {
            const uid = req.user!.uid;
            const { exerciseName, videoLink } = req.body;

            if (!exerciseName || typeof exerciseName !== 'string' || exerciseName.trim() === '') {
                return res.status(400).json({ success: false, message: 'exerciseName is required' });
            }
            if (!videoLink || typeof videoLink !== 'string' || videoLink.trim() === '') {
                return res.status(400).json({ success: false, message: 'videoLink is required' });
            }

            const entry: VideoLibraryEntry = { exerciseName: exerciseName.trim(), videoLink: videoLink.trim() };
            const docRef = firestore.collection('users').doc(uid);
            const doc = await docRef.get();
            const library: VideoLibraryEntry[] = doc.data()?.videoLibrary ?? [];
            library.push(entry);
            await docRef.update({ videoLibrary: library });

            return res.status(201).json({ success: true, data: entry });
        } catch (error: any) {
            console.error('Error in addVideoLibraryEntry:', error);
            return res.status(500).json({ success: false, message: 'Failed to add video library entry' });
        }
    }

    static async updateVideoLibraryEntry(req: AuthenticatedRequest, res: Response) {
        try {
            const uid = req.user!.uid;
            const index = parseInt(req.params.index, 10);
            const { exerciseName, videoLink } = req.body;

            if (isNaN(index) || index < 0) {
                return res.status(400).json({ success: false, message: 'Invalid index' });
            }

            const docRef = firestore.collection('users').doc(uid);
            const doc = await docRef.get();
            const library: VideoLibraryEntry[] = doc.data()?.videoLibrary ?? [];

            if (index >= library.length) {
                return res.status(404).json({ success: false, message: 'Entry not found' });
            }

            if (exerciseName !== undefined) library[index].exerciseName = exerciseName.trim();
            if (videoLink !== undefined) library[index].videoLink = videoLink.trim();
            await docRef.update({ videoLibrary: library });

            return res.status(200).json({ success: true, data: library[index] });
        } catch (error: any) {
            console.error('Error in updateVideoLibraryEntry:', error);
            return res.status(500).json({ success: false, message: 'Failed to update video library entry' });
        }
    }

    static async deleteVideoLibraryEntry(req: AuthenticatedRequest, res: Response) {
        try {
            const uid = req.user!.uid;
            const index = parseInt(req.params.index, 10);

            if (isNaN(index) || index < 0) {
                return res.status(400).json({ success: false, message: 'Invalid index' });
            }

            const docRef = firestore.collection('users').doc(uid);
            const doc = await docRef.get();
            const library: VideoLibraryEntry[] = doc.data()?.videoLibrary ?? [];

            if (index >= library.length) {
                return res.status(404).json({ success: false, message: 'Entry not found' });
            }

            library.splice(index, 1);
            await docRef.update({ videoLibrary: library });

            return res.status(200).json({ success: true, message: 'Entry deleted' });
        } catch (error: any) {
            console.error('Error in deleteVideoLibraryEntry:', error);
            return res.status(500).json({ success: false, message: 'Failed to delete video library entry' });
        }
    }
}

export default CoachController;
