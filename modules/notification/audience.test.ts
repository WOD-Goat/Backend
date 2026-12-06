import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import {
  Audience,
  canonicalPushToken,
  classifyRecipient,
  pushTokenSpellings,
  confirmToken,
  parseAudience,
  parseMessage,
  RecipientFields,
  resolveSharedDevices,
} from './audience';

const GROUP_TYPES = ['everyone', 'free', 'athlete_pro', 'coaches', 'athletes'] as const;
const NOW = new Date('2026-11-29T10:00:00.000Z');
const PAST = '2026-11-29T09:59:59.999Z';
const FUTURE = '2026-11-29T10:00:00.001Z';
const TOKEN = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const OTHER_TOKEN = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

const ids = (count: number) => Array.from({ length: count }, (_, i) => `user_${i}`);

describe('parseAudience', () => {
  it.each(GROUP_TYPES)('accepts %s', (type) => {
    expect(parseAudience({ type })).toEqual({ ok: true, value: { type } });
  });

  it('accepts users with 1 and 500 ids, as a copy', () => {
    const userIds = ids(500);
    const result = parseAudience({ type: 'users', userIds });
    expect(result).toEqual({ ok: true, value: { type: 'users', userIds } });
    expect(result.ok && result.value.type === 'users' && result.value.userIds).not.toBe(userIds);
    expect(parseAudience({ type: 'users', userIds: ['a.b'] }).ok).toBe(true);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['a string', 'everyone'],
    ['a number', 1],
    ['a boolean', true],
    ['an empty array', []],
    ['an array of audiences', [{ type: 'everyone' }]],
    ['a class instance', new Date()],
    ['an empty object', {}],
    ['an inherited type', Object.create({ type: 'everyone' })],
    ['type missing', { userIds: ['a'] }],
    ['type empty', { type: '' }],
    ['type all', { type: 'all' }],
    ['type coach', { type: 'coach' }],
    ['type in other case', { type: 'Everyone' }],
    ['type padded', { type: ' everyone' }],
    ['type as an array', { type: ['everyone'] }],
    ['an unknown key', { type: 'everyone', extra: 1 }],
    ['a __proto__ key', JSON.parse('{"type":"everyone","__proto__":{}}')],
    ['an unknown key on users', { type: 'users', userIds: ['a'], target: 'all' }],
    ['users without userIds', { type: 'users' }],
    ['userIds not an array', { type: 'users', userIds: 'a' }],
    ['userIds array-like', { type: 'users', userIds: { 0: 'a', length: 1 } }],
    ['userIds empty', { type: 'users', userIds: [] }],
    ['501 ids', { type: 'users', userIds: ids(501) }],
    ['duplicate ids', { type: 'users', userIds: ['a', 'b', 'a'] }],
    ['a number id', { type: 'users', userIds: ['a', 2] }],
    ['a null id', { type: 'users', userIds: [null] }],
    ['a nested array id', { type: 'users', userIds: [['a']] }],
    ['a sparse array', { type: 'users', userIds: new Array(2) }],
    ['an empty id', { type: 'users', userIds: [''] }],
    ['a blank id', { type: 'users', userIds: ['a', ' \t\n'] }],
    ['an id with a slash', { type: 'users', userIds: ['a/b'] }],
    ['a path id', { type: 'users', userIds: ['a/subcollection/b'] }],
    ['id .', { type: 'users', userIds: ['.'] }],
    ['id ..', { type: 'users', userIds: ['..'] }],
    ['a reserved id', { type: 'users', userIds: ['__name__'] }],
    ['an id over 1500 bytes', { type: 'users', userIds: ['a'.repeat(1501)] }],
    ['a lone surrogate id', { type: 'users', userIds: ['a\ud800'] }],
  ])('rejects %s', (_name, input) => {
    expect(parseAudience(input)).toEqual({ ok: false, error: expect.any(String) });
  });

  it.each(GROUP_TYPES)('rejects userIds on %s, even empty or undefined', (type) => {
    for (const userIds of [['a'], [], undefined]) {
      expect(parseAudience({ type, userIds }).ok).toBe(false);
    }
  });
});

describe('parseMessage', () => {
  it('trims both fields', () => {
    expect(parseMessage('  Hi ', '\n There\t')).toEqual({ ok: true, value: { title: 'Hi', body: 'There' } });
  });

  it('accepts the limits, measured after trimming', () => {
    const title = 't'.repeat(65);
    const body = 'b'.repeat(180);
    expect(parseMessage(` ${title} `, ` ${body} `)).toEqual({ ok: true, value: { title, body } });
    expect(parseMessage('t', 'b').ok).toBe(true);
  });

  it.each([undefined, null, 1, true, ['Hi'], { text: 'Hi' }, '', '   '])('rejects %j', (value) => {
    expect(parseMessage(value, 'body').ok).toBe(false);
    expect(parseMessage('title', value).ok).toBe(false);
  });

  it('rejects text over the limits', () => {
    expect(parseMessage('t'.repeat(66), 'b').ok).toBe(false);
    expect(parseMessage('t', 'b'.repeat(181)).ok).toBe(false);
  });

  it('counts UTF-16 code units', () => {
    expect(parseMessage('\u{1F4AA}'.repeat(32), 'b').ok).toBe(true);
    expect(parseMessage('\u{1F4AA}'.repeat(33), 'b').ok).toBe(false);
  });
});

describe('classifyRecipient', () => {
  const notIn = { outcome: 'not_in_audience' };
  const eligible = { outcome: 'eligible', token: TOKEN };
  const excluded = (reason: string) => ({ outcome: 'excluded', reason });

  const athlete: RecipientFields = { userType: 'athlete', expoPushToken: TOKEN };
  const pro: RecipientFields = { ...athlete, subscription: { status: 'active', entitlements: ['athlete_pro'] } };
  const coach: RecipientFields = {
    userType: 'coach',
    coachStatus: 'active',
    coachSubscription: { expiresAt: FUTURE },
    expoPushToken: TOKEN,
  };

  const classify = (user: RecipientFields, type: (typeof GROUP_TYPES)[number]) =>
    classifyRecipient('u1', user, { type }, NOW);
  const pick = (user: RecipientFields) =>
    classifyRecipient('u1', user, { type: 'users', userIds: ['u1'] }, NOW);

  it('splits athletes, Pro athletes and coaches', () => {
    expect(GROUP_TYPES.map((type) => classify(athlete, type))).toEqual([eligible, eligible, notIn, notIn, eligible]);
    expect(GROUP_TYPES.map((type) => classify(pro, type))).toEqual([eligible, notIn, eligible, notIn, eligible]);
    expect(GROUP_TYPES.map((type) => classify(coach, type))).toEqual([eligible, notIn, notIn, eligible, notIn]);
  });

  it('treats a missing userType as athlete', () => {
    const user = { expoPushToken: TOKEN };
    expect(classify(user, 'athletes')).toEqual(eligible);
    expect(classify(user, 'free')).toEqual(eligible);
    expect(classify(user, 'coaches')).toEqual(notIn);
  });

  it.each([null, '', 'admin', 'Coach', 1])('treats userType %j as not a coach', (userType) => {
    expect(classify({ ...athlete, userType }, 'athletes')).toEqual(eligible);
    expect(classify({ ...athlete, userType }, 'coaches')).toEqual(notIn);
  });

  it('treats a pending coach applicant as an athlete', () => {
    const applicant = { ...athlete, coachApplication: { status: 'pending' } };
    expect(classify(applicant, 'athletes')).toEqual(eligible);
    expect(classify(applicant, 'coaches')).toEqual(notIn);
  });

  it('ignores coach fields on an athlete', () => {
    const user = { ...athlete, coachStatus: 'active', coachSubscription: { expiresAt: FUTURE } };
    expect(classify(user, 'coaches')).toEqual(notIn);
  });

  /** [in free, in athlete_pro] */
  const planOf = (subscription: unknown) => {
    const user = { ...athlete, subscription };
    expect(classify(user, 'athletes')).toEqual(eligible);
    expect(classify(user, 'everyone')).toEqual(eligible);
    return [classify(user, 'free'), classify(user, 'athlete_pro')];
  };
  const asFree = [eligible, notIn];
  const asPro = [notIn, eligible];
  const asNeither = [notIn, notIn];

  it.each([
    ['missing', undefined],
    ['past', PAST],
    ['future', FUTURE],
    ['unreadable', 'soon'],
  ])('keeps an active subscription Pro with a %s expiry', (_name, expiresAt) => {
    expect(planOf({ status: 'active', entitlements: ['athlete_pro'], expiresAt })).toEqual(asPro);
  });

  describe.each(['cancelled', 'grace_period'])('a %s subscription', (status) => {
    const subscription = (expiresAt: unknown) => ({ status, entitlements: ['athlete_pro'], expiresAt });

    it('is Pro until it expires', () => {
      expect(planOf(subscription(FUTURE))).toEqual(asPro);
    });

    it.each([
      ['in the past', PAST],
      ['exactly now', NOW.toISOString()],
    ])('is free when the expiry is %s', (_name, expiresAt) => {
      expect(planOf(subscription(expiresAt))).toEqual(asFree);
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['empty', ''],
      ['unparseable', 'next year'],
      ['a number', Date.parse(FUTURE)],
      ['a Date', new Date(FUTURE)],
      ['a timestamp object', { _seconds: 9999999999 }],
      ['in an array', [FUTURE]],
    ])('is neither free nor Pro when the expiry is %s', (_name, expiresAt) => {
      expect(planOf(subscription(expiresAt))).toEqual(asNeither);
    });

    it.each([[[]], [['coach_pro']], [undefined]])(
      'with entitlements %j is neither while running and free once expired',
      (entitlements) => {
        expect(planOf({ status, entitlements, expiresAt: FUTURE })).toEqual(asNeither);
        expect(planOf({ status, entitlements, expiresAt: PAST })).toEqual(asFree);
      }
    );

    it('is neither free nor Pro when now is invalid', () => {
      const user = { ...athlete, subscription: subscription(FUTURE) };
      for (const type of ['free', 'athlete_pro'] as const) {
        expect(classifyRecipient('u1', user, { type }, new Date('x'))).toEqual(notIn);
      }
    });
  });

  it.each(['expired', 'paused', 'Active', ''])('counts status %j as free, even with a future expiry', (status) => {
    expect(planOf({ status, entitlements: ['athlete_pro'], expiresAt: FUTURE })).toEqual(asFree);
  });

  it('counts a null subscription as free', () => {
    expect(classify({ ...athlete, subscription: null }, 'free')).toEqual(eligible);
  });

  it.each([[[]], [['coach_pro']], [undefined], ['athlete_pro']])(
    'puts an active subscription with entitlements %j in neither free nor Pro',
    (entitlements) => {
      const user = { ...athlete, subscription: { status: 'active', entitlements } };
      expect(classify(user, 'free')).toEqual(notIn);
      expect(classify(user, 'athlete_pro')).toEqual(notIn);
    }
  );

  it.each([['active'], [true], [[]], [{}], [{ status: 1 }], [{ entitlements: ['athlete_pro'] }]])(
    'puts malformed subscription %j in neither free nor Pro',
    (subscription) => {
      const user = { ...athlete, subscription };
      expect(classify(user, 'free')).toEqual(notIn);
      expect(classify(user, 'athlete_pro')).toEqual(notIn);
      expect(classify(user, 'athletes')).toEqual(eligible);
    }
  );

  it.each([
    ['no coachSubscription', undefined],
    ['null coachSubscription', null],
    ['no expiry', { maxAthletes: 10 }],
    ['null expiry', { expiresAt: null }],
    ['future expiry', { expiresAt: FUTURE }],
  ])('includes an active coach with %s', (_name, coachSubscription) => {
    expect(classify({ ...coach, coachSubscription }, 'coaches')).toEqual(eligible);
  });

  it.each([
    ['past', { expiresAt: PAST }],
    ['exactly now', { expiresAt: NOW.toISOString() }],
    ['unparseable', { expiresAt: 'next year' }],
    ['empty', { expiresAt: '' }],
    ['a number', { expiresAt: Date.parse(FUTURE) }],
    ['a Date', { expiresAt: new Date(FUTURE) }],
    ['a timestamp object', { expiresAt: { _seconds: 9999999999 } }],
    ['in a string', FUTURE],
    ['in an array', [{ expiresAt: FUTURE }]],
  ])('excludes a coach whose expiry is %s', (_name, coachSubscription) => {
    expect(classify({ ...coach, coachSubscription }, 'coaches')).toEqual(excluded('coach_inactive'));
  });

  it.each([undefined, null, 'suspended', 'Active', true])('excludes a coach with coachStatus %j', (coachStatus) => {
    expect(classify({ ...coach, coachStatus }, 'coaches')).toEqual(excluded('coach_inactive'));
  });

  it('excludes coaches when now is invalid', () => {
    expect(classifyRecipient('u1', coach, { type: 'coaches' }, new Date('x'))).toEqual(excluded('coach_inactive'));
  });

  it('keeps inactive coaches in everyone and picked users', () => {
    const inactive = { ...coach, coachStatus: 'suspended', coachSubscription: { expiresAt: PAST } };
    expect(classify(inactive, 'everyone')).toEqual(eligible);
    expect(pick(inactive)).toEqual(eligible);
  });

  it.each([true, 'true', 'false', 1, 0, {}])('excludes a user with suspended %j everywhere', (suspended) => {
    expect(classify({ ...athlete, suspended }, 'everyone')).toEqual(excluded('suspended'));
    expect(classify({ ...athlete, suspended }, 'athletes')).toEqual(excluded('suspended'));
    expect(classify({ ...athlete, suspended }, 'free')).toEqual(excluded('suspended'));
    expect(classify({ ...pro, suspended }, 'athlete_pro')).toEqual(excluded('suspended'));
    expect(classify({ ...coach, suspended }, 'coaches')).toEqual(excluded('suspended'));
    expect(pick({ ...athlete, suspended })).toEqual(excluded('suspended'));
  });

  it.each([false, null, undefined])('does not treat suspended %j as suspended', (suspended) => {
    expect(classify({ ...athlete, suspended }, 'everyone')).toEqual(eligible);
  });

  it('does not count suspended users outside the audience', () => {
    expect(classify({ ...coach, suspended: true }, 'athletes')).toEqual(notIn);
    expect(classify({ ...athlete, suspended: true }, 'coaches')).toEqual(notIn);
    expect(classify({ ...pro, suspended: true }, 'free')).toEqual(notIn);
  });

  it('reports suspended before coach_inactive, and both before token problems', () => {
    expect(classify({ userType: 'coach', suspended: true }, 'coaches')).toEqual(excluded('suspended'));
    expect(classify({ userType: 'coach' }, 'coaches')).toEqual(excluded('coach_inactive'));
  });

  it.each([undefined, null, ''])('reports token %j as no_token', (expoPushToken) => {
    expect(classify({ ...athlete, expoPushToken }, 'everyone')).toEqual(excluded('no_token'));
  });

  it.each([' ', 'abc', 'ExponentPushToken[abc', 1, [TOKEN], {}])(
    'reports token %j as invalid_token',
    (expoPushToken) => {
      expect(classify({ ...athlete, expoPushToken }, 'everyone')).toEqual(excluded('invalid_token'));
    }
  );

  it('never selects a user who was not picked', () => {
    const audience: Audience = { type: 'users', userIds: ['u2'] };
    expect(classifyRecipient('u1', athlete, audience, NOW)).toEqual(notIn);
    expect(classifyRecipient('u1', { suspended: true }, audience, NOW)).toEqual(notIn);
  });

  it('selects nobody for an unknown audience type', () => {
    // Cast: simulates a bad stored audience, which the type does not allow.
    const audience = { type: 'all' } as unknown as Audience;
    expect(classifyRecipient('u1', athlete, audience, NOW)).toEqual(notIn);
  });
});

describe('resolveSharedDevices', () => {
  const a = { uid: 'a', token: TOKEN };
  const b = { uid: 'b', token: TOKEN };
  const c = { uid: 'c', token: OTHER_TOKEN };
  const shared = (uid: string) => ({ uid, reason: 'shared_device' });

  it('returns nothing for no candidates', () => {
    expect(resolveSharedDevices([], new Map())).toEqual({ recipients: [], messages: [], excluded: [] });
  });

  it('sends one message per token when every holder is a candidate', () => {
    const holders = new Map([
      [TOKEN, ['b', 'a']],
      [OTHER_TOKEN, ['c']],
    ]);
    expect(resolveSharedDevices([a, c, b], holders)).toEqual({
      recipients: [a, c, b],
      messages: [
        { token: TOKEN, uids: ['a', 'b'] },
        { token: OTHER_TOKEN, uids: ['c'] },
      ],
      excluded: [],
    });
  });

  it('blocks a token held by a user who is not a candidate, leaving other tokens', () => {
    const holders = new Map([
      [TOKEN, ['a', 'b', 'x']],
      [OTHER_TOKEN, ['c']],
    ]);
    expect(resolveSharedDevices([a, b, c], holders)).toEqual({
      recipients: [c],
      messages: [{ token: OTHER_TOKEN, uids: ['c'] }],
      excluded: [shared('a'), shared('b')],
    });
  });

  it('blocks a token when a selected holder is suspended', () => {
    const audience: Audience = { type: 'users', userIds: ['a', 'b'] };
    const docs: [string, RecipientFields][] = [
      ['a', { expoPushToken: TOKEN }],
      ['b', { expoPushToken: TOKEN, suspended: true }],
    ];
    const candidates = docs.flatMap(([uid, doc]) => {
      const result = classifyRecipient(uid, doc, audience, NOW);
      return result.outcome === 'eligible' ? [{ uid, token: result.token }] : [];
    });
    expect(resolveSharedDevices(candidates, new Map([[TOKEN, ['a', 'b']]]))).toEqual({
      recipients: [],
      messages: [],
      excluded: [shared('a')],
    });
  });

  it('blocks a token when a holder is a candidate with another token', () => {
    const holders = new Map([
      [TOKEN, ['a', 'c']],
      [OTHER_TOKEN, ['c']],
    ]);
    const result = resolveSharedDevices([a, c], holders);
    expect(result.recipients).toEqual([c]);
    expect(result.excluded).toEqual([shared('a')]);
  });

  it.each([
    ['absent', new Map<string, string[]>()],
    ['empty', new Map([[TOKEN, [] as string[]]])],
    ['without the candidate', new Map([[TOKEN, ['b']]])],
  ])('fails closed when the holders of a token are %s', (_name, holders) => {
    expect(resolveSharedDevices([a], holders)).toEqual({ recipients: [], messages: [], excluded: [shared('a')] });
  });

  it('throws on a repeated candidate uid', () => {
    expect(() => resolveSharedDevices([a, { uid: 'a', token: OTHER_TOKEN }], new Map())).toThrow();
    expect(() => resolveSharedDevices([a, a], new Map([[TOKEN, ['a']]]))).toThrow();
  });
});

describe('confirmToken', () => {
  const recipients = [
    { uid: 'b', token: OTHER_TOKEN },
    { uid: 'a', token: TOKEN },
  ];
  const base = confirmToken('c1', recipients, 'Title', 'Body');

  it('is the sha256 hex of the documented encoding', () => {
    const encoded = JSON.stringify([
      'c1',
      [
        ['a', TOKEN],
        ['b', OTHER_TOKEN],
      ],
      'Title',
      'Body',
    ]);
    expect(base).toBe(createHash('sha256').update(encoded, 'utf8').digest('hex'));
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not depend on recipient order and does not reorder the input', () => {
    const input = [...recipients];
    expect(confirmToken('c1', [...input].reverse(), 'Title', 'Body')).toBe(base);
    confirmToken('c1', input, 'Title', 'Body');
    expect(input).toEqual(recipients);
  });

  it.each([
    ['campaign id', confirmToken('c2', recipients, 'Title', 'Body')],
    ['title', confirmToken('c1', recipients, 'title', 'Body')],
    ['body', confirmToken('c1', recipients, 'Title', 'Body ')],
    ['a removed recipient', confirmToken('c1', recipients.slice(1), 'Title', 'Body')],
    ['an added recipient', confirmToken('c1', [...recipients, { uid: 'c', token: TOKEN }], 'Title', 'Body')],
    ['a changed uid', confirmToken('c1', [recipients[0], { uid: 'z', token: TOKEN }], 'Title', 'Body')],
    ['a changed token', confirmToken('c1', [recipients[0], { uid: 'a', token: OTHER_TOKEN }], 'Title', 'Body')],
    [
      'swapped tokens',
      confirmToken(
        'c1',
        [
          { uid: 'b', token: TOKEN },
          { uid: 'a', token: OTHER_TOKEN },
        ],
        'Title',
        'Body'
      ),
    ],
    ['swapped title and body', confirmToken('c1', recipients, 'Body', 'Title')],
  ])('changes with %s', (_name, token) => {
    expect(token).not.toBe(base);
  });

  it('keeps field boundaries', () => {
    expect(confirmToken('c', [], 'ab', 'c')).not.toBe(confirmToken('c', [], 'a', 'bc'));
    expect(confirmToken('c', [], 'a","b', 'c')).not.toBe(confirmToken('c', [], 'a', 'b","c'));
    expect(confirmToken('c', [{ uid: 'a:b', token: 'c' }], 't', 'b')).not.toBe(
      confirmToken('c', [{ uid: 'a', token: 'b:c' }], 't', 'b')
    );
    expect(confirmToken('c', [], '\ud800', 'b')).not.toBe(confirmToken('c', [], '\ud801', 'b'));
  });
});

describe('canonicalPushToken', () => {
  it('makes both prefixes, in any case, one spelling', () => {
    const canonical = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
    for (const spelling of [
      canonical,
      'ExpoPushToken[aaaaaaaaaaaaaaaaaaaaaa]',
      'exponentpushtoken[aaaaaaaaaaaaaaaaaaaaaa]',
      ' ExpoPushToken[aaaaaaaaaaaaaaaaaaaaaa] ',
    ]) {
      expect(canonicalPushToken(spelling)).toBe(canonical);
    }
  });

  it('keeps the id case and leaves other values alone', () => {
    expect(canonicalPushToken('ExpoPushToken[AbC]')).toBe('ExponentPushToken[AbC]');
    expect(canonicalPushToken('nonsense')).toBe('nonsense');
    expect(canonicalPushToken(undefined)).toBeUndefined();
    expect(canonicalPushToken(5)).toBe(5);
  });

  it('lists every stored spelling for a query', () => {
    expect(pushTokenSpellings('ExpoPushToken[abc]').sort()).toEqual(
      ['ExpoPushToken[abc]', 'ExponentPushToken[abc]'].sort()
    );
    expect(pushTokenSpellings('nonsense')).toEqual(['nonsense']);
  });

  it('classifyRecipient returns the canonical token', () => {
    expect(
      classifyRecipient('u', { expoPushToken: 'ExpoPushToken[aaaaaaaaaaaaaaaaaaaaaa]' }, { type: 'everyone' }, NOW)
    ).toEqual({ outcome: 'eligible', token: TOKEN });
  });
});
