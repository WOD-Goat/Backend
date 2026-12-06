import type { Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminRequest } from '../../middleware/adminAuth';
import { classifyRecipient } from '../notification/audience';
import AdminController from './controller';

// No Firebase in this test: one fake user doc.
const fake = vi.hoisted(() => ({
  data: undefined as Record<string, unknown> | undefined,
  update: vi.fn(),
}));
vi.mock('../../config/firebase', () => ({
  firestore: {
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: fake.data !== undefined, data: () => fake.data }),
        update: fake.update,
      }),
    }),
  },
  auth: {},
}));

const NOW = new Date('2026-12-01T10:00:00.000Z');
const subscription = {
  status: 'active',
  entitlements: ['athlete_pro'],
  expiresAt: '2027-01-01T00:00:00.000Z',
  store: 'app_store',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const updated = { status: 200, body: { success: true, message: 'User updated', uid: 'u1' } };

async function patch(body: unknown) {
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
  const req = { params: { id: 'u1' }, body };
  await AdminController.updateUser(req as unknown as AdminRequest, res as unknown as Response);
  return result;
}

describe('PATCH /api/admin/users/:id revokeSubscription', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fake.data = { subscription };
    fake.update.mockReset();
    return () => {
      vi.useRealTimers();
    };
  });

  it('cancels the subscription and ends it now', async () => {
    expect(await patch({ revokeSubscription: true })).toEqual(updated);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({
      updatedAt: NOW,
      'subscription.status': 'cancelled',
      'subscription.expiresAt': NOW.toISOString(),
      'subscription.updatedAt': NOW.toISOString(),
    });
  });

  it('moves the user from the Pro audience to the free one at once', async () => {
    await patch({ revokeSubscription: true });
    const written = fake.update.mock.calls[0][0] as Record<string, unknown>;
    const token = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
    const user = {
      expoPushToken: token,
      subscription: {
        ...subscription,
        status: written['subscription.status'],
        expiresAt: written['subscription.expiresAt'],
      },
    };
    expect(classifyRecipient('u1', user, { type: 'free' }, NOW)).toEqual({ outcome: 'eligible', token });
    expect(classifyRecipient('u1', user, { type: 'athlete_pro' }, NOW)).toEqual({
      outcome: 'not_in_audience',
    });
  });

  it.each([
    ['no subscription', {}],
    ['a null subscription', { subscription: null }],
  ])('creates no subscription for a user with %s', async (_name, data) => {
    fake.data = data;
    expect(await patch({ revokeSubscription: true })).toEqual(updated);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({ updatedAt: NOW });
  });

  it('still applies the other fields for a user with no subscription', async () => {
    fake.data = {};
    expect(await patch({ revokeSubscription: true, suspended: true })).toEqual(updated);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({ updatedAt: NOW, suspended: true });
  });

  it('rejects granting and revoking in one request, writing nothing', async () => {
    const grantSubscription = { tier: 'athlete_pro', expiresAt: '2027-01-01' };
    expect(await patch({ grantSubscription, revokeSubscription: true })).toEqual({
      status: 400,
      body: {
        success: false,
        message: 'grantSubscription and revokeSubscription cannot be used together',
      },
    });
    expect(fake.update).not.toHaveBeenCalled();
  });
});
