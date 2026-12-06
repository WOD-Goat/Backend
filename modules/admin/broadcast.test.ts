import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { AdminRequest } from '../../middleware/adminAuth';
import AdminController from './controller';

// No Firebase in this test: the config module is replaced and any use is recorded.
const collection = vi.hoisted(() => vi.fn());
vi.mock('../../config/firebase', () => ({ firestore: { collection }, auth: {} }));

describe('POST /api/admin/notifications/broadcast (disabled)', () => {
  it.each([
    ['a valid body', { title: 'Title', body: 'Body', target: 'all' }],
    ['no target', { title: 'Title', body: 'Body' }],
    ['an empty body', {}],
  ])('answers 410 for %s, sending and logging nothing', async (_name, body) => {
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

    await AdminController.broadcastNotification({ body } as unknown as AdminRequest, res as unknown as Response);

    expect(result).toEqual({
      status: 410,
      body: {
        success: false,
        code: 'BROADCAST_DISABLED',
        message: 'Broadcast is disabled. Use POST /api/admin/notifications/campaigns.',
      },
    });
    expect(collection).not.toHaveBeenCalled();
  });
});
