import type { Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminRequest } from '../../middleware/adminAuth';
import { NotificationService } from '../notification/notification.service';
import AdminController from './controller';

// No Firebase in this test: the config module and the sender are replaced.
const add = vi.hoisted(() => vi.fn());
vi.mock('../../config/firebase', () => ({ firestore: { collection: () => ({ add }) }, auth: {} }));
vi.mock('../notification/notification.service', () => ({
  NotificationService: { sendBroadcastToSegment: vi.fn() },
}));

const message = { title: 'Title', body: 'Body' };
const sent = { attempted: 1, succeeded: 1, failed: 0, invalidTokens: [] };

async function broadcast(body: unknown) {
  const result: { status?: number; body?: Record<string, unknown> } = {};
  const res = {
    status(code: number) {
      result.status = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      result.body = payload;
      return this;
    },
  };
  const req = { body, admin: { email: 'admin@example.com' } };
  await AdminController.broadcastNotification(req as unknown as AdminRequest, res as unknown as Response);
  return result;
}

describe('POST /api/admin/notifications/broadcast', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(NotificationService.sendBroadcastToSegment).mockResolvedValue(sent);
  });

  it.each([
    ['missing', {}],
    ['undefined', { target: undefined }],
    ['null', { target: null }],
    ['empty', { target: '' }],
    ['unknown', { target: 'athletes' }],
    ['in another case', { target: 'All' }],
    ['an array', { target: ['all'] }],
  ])('rejects a target that is %s, sending and logging nothing', async (_name, extra) => {
    expect(await broadcast({ ...message, ...extra })).toEqual({
      status: 400,
      body: { success: false, message: 'target must be one of: all, free, athlete_pro, coach' },
    });
    expect(NotificationService.sendBroadcastToSegment).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it.each(['all', 'free', 'athlete_pro', 'coach'])('sends to %s and logs it', async (target) => {
    expect(await broadcast({ ...message, target })).toEqual({
      status: 200,
      body: { success: true, result: sent },
    });
    expect(NotificationService.sendBroadcastToSegment).toHaveBeenCalledExactlyOnceWith(
      'Title',
      'Body',
      target,
      undefined
    );
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target, recipients: 1, result: sent }));
  });
});
