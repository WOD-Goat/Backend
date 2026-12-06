import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import NotificationModel from './model';

// No Firebase in this test: one fake user doc, read and written through a fake transaction.
const fake = vi.hoisted(() => ({
  data: undefined as Record<string, unknown> | undefined,
  update: vi.fn(),
  path: [] as string[],
}));

vi.mock('../../config/firebase', () => ({
  firestore: {
    collection: (collection: string) => ({
      doc: (id: string) => {
        fake.path = [collection, id];
        return { id };
      },
    }),
    runTransaction: async (run: (transaction: unknown) => Promise<unknown>) =>
      run({ get: async () => ({ data: () => fake.data }), update: fake.update }),
  },
}));

const TOKEN = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';

describe('NotificationModel.removePushTokenIfCurrent', () => {
  beforeEach(() => {
    fake.data = undefined;
    fake.update.mockReset();
  });

  it('removes the token the user still has', async () => {
    fake.data = { expoPushToken: TOKEN };
    expect(await NotificationModel.removePushTokenIfCurrent('u1', TOKEN)).toBe(true);
    expect(fake.path).toEqual(['users', 'u1']);
    expect(fake.update).toHaveBeenCalledExactlyOnceWith(
      { id: 'u1' },
      {
        expoPushToken: FieldValue.delete(),
        expoPushTokenUpdatedAt: FieldValue.delete(),
        updatedAt: expect.any(Date),
      }
    );
  });

  it.each([
    ['another token', { expoPushToken: 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]' }],
    ['no token', {}],
    ['no doc', undefined],
  ])('writes nothing when the user has %s', async (_name, data) => {
    fake.data = data;
    expect(await NotificationModel.removePushTokenIfCurrent('u1', TOKEN)).toBe(false);
    expect(fake.update).not.toHaveBeenCalled();
  });
});
