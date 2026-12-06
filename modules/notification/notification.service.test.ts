import type { ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import NotificationModel, { type UserTokenRecord } from './model';
import { NotificationService } from './notification.service';

// No Firebase and no network: the model and the Expo client are fakes.
vi.mock('./model', () => ({
  default: { getUsersWithTokensPaginated: vi.fn(), removePushTokenIfCurrent: vi.fn() },
}));

const send = vi.hoisted(() => vi.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>());

vi.mock('expo-server-sdk', () => ({
  default: class FakeExpo {
    static isExpoPushToken(token: unknown) {
      return typeof token === 'string' && token.startsWith('ExponentPushToken[');
    }
    sendPushNotificationsAsync = send;
  },
}));

const tokenOf = (name: string) => `ExponentPushToken[${name}]`;
const user = (uid: string, token = tokenOf(uid)): UserTokenRecord => ({
  uid,
  expoPushToken: token,
  timezone: 'Africa/Cairo',
  lastWorkoutDate: null,
  currentStreak: 0,
  name: uid,
  subscriptionStatus: null,
  subscriptionEntitlements: [],
  userType: 'athlete',
});
const users = (count: number, from = 0) => Array.from({ length: count }, (_, i) => user(`u${from + i}`));

const ok: ExpoPushTicket = { status: 'ok', id: 'receipt' };
const unregistered: ExpoPushTicket = {
  status: 'error',
  message: 'not registered',
  details: { error: 'DeviceNotRegistered' },
};
const tooBig: ExpoPushTicket = { status: 'error', message: 'too big', details: { error: 'MessageTooBig' } };

/** Answers each message with the ticket for its token. */
const ticketsByToken =
  (dead: string[]) =>
  async (messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> =>
    messages.map((message) => (dead.includes(message.to as string) ? unregistered : ok));

function stored(...pages: UserTokenRecord[][]) {
  vi.mocked(NotificationModel.getUsersWithTokensPaginated).mockImplementation(async function* () {
    yield* pages;
  });
}

const broadcast = () => NotificationService.sendBroadcastToSegment('Title', 'Body', 'all');
const removalCalls = () => vi.mocked(NotificationModel.removePushTokenIfCurrent).mock.calls;

describe('NotificationService.sendBroadcastToSegment', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    send.mockImplementation(ticketsByToken([]));
    vi.mocked(NotificationModel.removePushTokenIfCurrent).mockResolvedValue(true);
  });

  it('builds one message per user, in chunks of 100', async () => {
    stored(users(250));
    const result = await NotificationService.sendBroadcastToSegment('Title', 'Body', 'free', { deepLink: 'x' });
    expect(result).toEqual({ attempted: 250, succeeded: 250, failed: 0, invalidTokens: [] });
    expect(NotificationModel.getUsersWithTokensPaginated).toHaveBeenCalledWith(500, 'free');
    expect(send.mock.calls.map(([messages]) => messages.length)).toEqual([100, 100, 50]);
    expect(send.mock.calls[0][0][0]).toEqual({
      to: tokenOf('u0'),
      title: 'Title',
      body: 'Body',
      data: { deepLink: 'x' },
      sound: 'default',
    });
    expect(removalCalls()).toEqual([]);
  });

  it('matches tickets to their messages when later chunks finish first', async () => {
    stored(users(250));
    const answer = ticketsByToken([tokenOf('u3'), tokenOf('u105'), tokenOf('u249')]);
    const pending: (() => void)[] = [];
    send.mockImplementation(
      (messages) => new Promise((resolve) => pending.push(() => void answer(messages).then(resolve)))
    );

    const sending = broadcast();
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    for (const finish of [...pending].reverse()) {
      finish();
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(await sending).toEqual({
      attempted: 250,
      succeeded: 247,
      failed: 3,
      invalidTokens: ['u3', 'u105', 'u249'],
    });
    expect(removalCalls()).toEqual([
      ['u3', tokenOf('u3')],
      ['u105', tokenOf('u105')],
      ['u249', tokenOf('u249')],
    ]);
  });

  it('keeps messages aligned with users when one has an invalid token', async () => {
    stored([user('a'), user('bad', 'not-a-token'), user('c')]);
    send.mockImplementation(ticketsByToken([tokenOf('c')]));
    expect(await broadcast()).toEqual({ attempted: 2, succeeded: 1, failed: 1, invalidTokens: ['c'] });
    expect(removalCalls()).toEqual([['c', tokenOf('c')]]);
  });

  it('removes a shared dead token from every user holding it', async () => {
    const shared = tokenOf('shared');
    stored([user('a', shared), user('b'), user('c', shared)]);
    send.mockImplementation(ticketsByToken([shared]));
    expect(await broadcast()).toEqual({ attempted: 3, succeeded: 1, failed: 2, invalidTokens: ['a', 'c'] });
    expect(removalCalls()).toEqual([
      ['a', shared],
      ['c', shared],
    ]);
  });

  it('lists only users whose token was actually removed', async () => {
    stored([user('a'), user('b')]);
    send.mockImplementation(ticketsByToken([tokenOf('a'), tokenOf('b')]));
    vi.mocked(NotificationModel.removePushTokenIfCurrent).mockImplementation(async (uid) => uid === 'b');
    expect(await broadcast()).toEqual({ attempted: 2, succeeded: 0, failed: 2, invalidTokens: ['b'] });
  });

  it('counts other ticket errors as failed without removing the token', async () => {
    stored([user('a')]);
    send.mockResolvedValue([tooBig]);
    expect(await broadcast()).toEqual({ attempted: 1, succeeded: 0, failed: 1, invalidTokens: [] });
    expect(removalCalls()).toEqual([]);
  });

  it('does not shift tickets when a chunk returns fewer than it sent', async () => {
    stored(users(150));
    send.mockImplementation(async (messages) =>
      // The first chunk loses its last 98 tickets; the second reports its first message.
      messages.length === 100 ? [ok, unregistered] : [unregistered, ...messages.slice(1).map(() => ok)]
    );
    expect(await broadcast()).toEqual({
      attempted: 150,
      succeeded: 50,
      failed: 100,
      invalidTokens: ['u1', 'u100'],
    });
    expect(removalCalls()).toEqual([
      ['u1', tokenOf('u1')],
      ['u100', tokenOf('u100')],
    ]);
  });

  it('adds up the pages', async () => {
    stored(users(2), users(2, 2));
    send.mockImplementation(ticketsByToken([tokenOf('u1'), tokenOf('u2')]));
    expect(await broadcast()).toEqual({ attempted: 4, succeeded: 2, failed: 2, invalidTokens: ['u1', 'u2'] });
  });

  it('sends nothing when there are no users', async () => {
    stored();
    expect(await broadcast()).toEqual({ attempted: 0, succeeded: 0, failed: 0, invalidTokens: [] });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects when a request to Expo fails', async () => {
    stored(users(1));
    send.mockRejectedValue(new Error('Expo is down'));
    await expect(broadcast()).rejects.toThrow('Expo is down');
    expect(removalCalls()).toEqual([]);
  });
});
