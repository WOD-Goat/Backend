import type { Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../../middleware/auth';
import UserController from './controller';

// No Firebase in this test: one fake user doc behind the real model.
const fake = vi.hoisted(() => ({
  data: undefined as Record<string, unknown> | undefined,
  update: vi.fn(),
}));
vi.mock('../../config/firebase', () => ({
  firestore: {
    collection: () => ({
      doc: () => ({
        get: async () => ({ data: () => fake.data }),
        update: fake.update,
      }),
    }),
  },
  auth: {},
}));

const mine = { token: 'mine', expiry: '2099-01-01T00:00:00.000Z' };
const second = { token: 'second', expiry: '2099-01-01T00:00:00.000Z' };
const expired = { token: 'expired', expiry: '2000-01-01T00:00:00.000Z' };
const cleared = {
  expoPushToken: FieldValue.delete(),
  expoPushTokenUpdatedAt: FieldValue.delete(),
  updatedAt: expect.any(Date),
};
const success = { status: 200, body: { success: true, message: 'Logged out successfully' } };

async function logout(body: unknown) {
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
  const req = { body, user: { uid: 'u1', email: 'sam@example.com' } };
  await UserController.logout(req as unknown as AuthenticatedRequest, res as unknown as Response);
  return result;
}

describe('POST /api/users/logout', () => {
  beforeEach(() => {
    fake.data = { refreshTokens: [mine, second, expired] };
    fake.update.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['one of the sessions', 'mine', [second, expired]],
    ['an expired session', 'expired', [mine, second]],
  ])('ends %s and removes the push token in one write', async (_name, refreshToken, left) => {
    expect(await logout({ refreshToken })).toEqual(success);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({ ...cleared, refreshTokens: left });
  });

  it.each([
    ['absent', {}],
    ['null', { refreshToken: null }],
  ])('ends every session and removes the push token when refreshToken is %s', async (_name, body) => {
    expect(await logout(body)).toEqual(success);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({ ...cleared, refreshTokens: [] });
  });

  it.each<[string, unknown]>([
    ['unknown', 'nope'],
    ['of another user', 'someone-elses-token'],
    ['a number', 7],
    ['a list', ['mine']],
    ['an object', { token: 'mine' }],
  ])('removes no session or push token when refreshToken is %s', async (_name, refreshToken) => {
    expect(await logout({ refreshToken })).toEqual(success);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({
      refreshTokens: [mine, second, expired],
      updatedAt: expect.any(Date),
    });
  });

  it('removes no push token when the user has no sessions', async () => {
    fake.data = {};
    expect(await logout({ refreshToken: 'mine' })).toEqual(success);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith({
      refreshTokens: [],
      updatedAt: expect.any(Date),
    });
  });

  it('still answers 500 when the write fails', async () => {
    fake.update.mockRejectedValue(new Error('No document to update'));
    expect(await logout({ refreshToken: 'mine' })).toEqual({
      status: 500,
      body: { success: false, message: 'Failed to clear refresh token: No document to update' },
    });
  });
});
