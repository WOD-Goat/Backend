/**
 * End-to-end check of the coach forward move (POST /api/programs/:id/members/:userId/move)
 * on a STAGING API, by calling the real HTTP endpoints only.
 * No Firebase credentials, no firebase-admin, no config/firebase import.
 *
 * The stored data (skips log with by: 'coach') is verified in the Firebase console
 * (the lines it prints), like the other staging checks.
 *
 * Safe to re-run: each run creates its own program. Expects the test accounts to
 * use the default timezone (Africa/Cairo). Do not run it across local midnight there.
 *
 * Usage:
 *   yarn check:staging-move <base-url>                    dry run (prints what it would do)
 *   yarn check:staging-move <base-url> --yes              actually run
 * The base URL may also come from the STAGING_API_URL env var. Hosts must contain
 * "staging" (or be localhost); api.wodgoat.com is refused.
 */
export {}; // makes this file a module so its names do not clash with other scripts

const TEST_PASSWORD = 'StagingTest#2026'; // obviously fake, staging only
const EMAIL_DOMAIN = 'wodgoat-staging.test';
const DURATION_DAYS = 6;
const MAX_REASON = 200;

interface Account {
  email: string;
  name: string;
  nickname: string;
}
interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}
interface Session {
  label: string;
  token: string;
  uid: string;
}

const account = (nickname: string): Account => ({
  email: `${nickname}.test@${EMAIL_DOMAIN}`,
  name: `Test ${nickname}`,
  nickname,
});
const COACH = account('coach');
const ATHLETES = ['athlete1', 'athlete2', 'athlete3'].map(account); // 3 is never a member

let passed = 0;
const failures: string[] = [];

function fail(message: string): never {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

/** Strict guard: only staging hosts or localhost. Runs before any network call. */
function validateBaseUrl(raw: string | undefined): string {
  if (!raw) fail('No API URL. Pass it as the first argument or set STAGING_API_URL.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail(`Invalid URL: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'api.wodgoat.com') fail('Refusing to run against the production API (api.wodgoat.com).');
  if (host === 'localhost' || host === '127.0.0.1') {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('Local URL must be http or https.');
  } else {
    if (url.protocol !== 'https:') fail('URL must be https (http is only allowed for localhost).');
    if (!/staging/.test(host)) fail(`Host "${host}" does not contain "staging". Refusing.`);
  }
  return url.origin;
}

async function api(base: string, method: string, path: string, body?: unknown, token?: string): Promise<ApiResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON response; leave body empty
  }
  return { status: res.status, body: parsed };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Status and body for failure reports. Any token field is redacted. */
function describe(r: ApiResult): string {
  const body = JSON.stringify(r.body, (key, value: unknown) => (/token/i.test(key) ? '[redacted]' : value));
  return `HTTP ${r.status} ${body}`;
}

function check(label: string, ok: boolean, detail?: string): boolean {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${label}`);
  } else {
    failures.push(label);
    console.log(`FAIL  ${label}${detail ? ` (${detail})` : ''}`);
  }
  return ok;
}

/** A check that later steps depend on: a failure stops the run. */
function must(label: string, ok: boolean, detail?: string): void {
  if (!check(label, ok, detail)) throw new Error(`Cannot continue after failed check: ${label}`);
}

/** A 400 with success false and a message but no code. */
function isBadRequest(r: ApiResult, message?: string): boolean {
  return (
    r.status === 400 &&
    r.body.success === false &&
    r.body.code === undefined &&
    typeof r.body.message === 'string' &&
    (message === undefined || r.body.message === message)
  );
}

/** Log in, registering first only when the account does not exist. */
async function signIn(base: string, who: Account): Promise<Session> {
  const credentials = { email: who.email, password: TEST_PASSWORD };
  let login = await api(base, 'POST', '/api/users/login', credentials);
  if (login.status === 401) {
    const reg = await api(base, 'POST', '/api/users/register', { ...credentials, name: who.name, nickname: who.nickname });
    must(`register ${who.email}`, reg.status === 201, describe(reg));
    login = await api(base, 'POST', '/api/users/login', credentials);
  }
  const token = login.body.accessToken;
  const uid = asRecord(login.body.user).uid;
  must(`log in ${who.email}`, login.status === 200 && typeof token === 'string' && typeof uid === 'string', describe(login));
  return { label: who.nickname, token: String(token), uid: String(uid) };
}

async function runChecks(base: string, onProgram: (id: string) => void): Promise<void> {
  console.log('\n--- Accounts');
  const coach = await signIn(base, COACH);
  const [main, second, outsider] = [await signIn(base, ATHLETES[0]), await signIn(base, ATHLETES[1]), await signIn(base, ATHLETES[2])];

  console.log(`\n--- Step 1: new program (${DURATION_DAYS} days, a workout every day)`);
  const created = await api(
    base,
    'POST',
    '/api/programs',
    { name: `Move Check ${new Date().toISOString()}`, description: 'Move check', durationDays: DURATION_DAYS },
    coach.token,
  );
  const program = asRecord(created.body.data);
  must('create program returns 201', created.status === 201 && typeof program.id === 'string', describe(created));
  const programId = String(program.id);
  onProgram(programId);
  const workoutIds = new Map<number, string>();
  for (let day = 1; day <= DURATION_DAYS; day += 1) {
    const r = await api(
      base,
      'POST',
      `/api/programs/${programId}/workouts`,
      { dayNumber: day, title: `Day ${day}`, wodType: 'raw', wods: [{ name: `Day ${day}`, rawText: '3 rounds of 10 squats' }] },
      coach.token,
    );
    const id = asRecord(r.body.data).id;
    must(`create workout day ${day}`, r.status === 201 && typeof id === 'string', describe(r));
    workoutIds.set(day, String(id));
  }
  const move = (who: Session, target: Session, body: unknown) =>
    api(base, 'POST', `/api/programs/${programId}/members/${target.uid}/move`, body, who.token);
  const submit = (who: Session, day: number) =>
    api(base, 'POST', `/api/programs/${programId}/workouts/${workoutIds.get(day)}/submit`, { results: [], comment: `move check day ${day}` }, who.token);
  const stats = (target: Session) => api(base, 'GET', `/api/programs/${programId}/members/${target.uid}`, undefined, coach.token);

  for (const who of [main, second]) {
    const startDate = `${new Date().toISOString().slice(0, 10)}T09:00:00.000Z`; // 09:00 UTC is the same date in Cairo
    const r = await api(base, 'POST', '/api/programs/join', { code: program.joinCode, startDate }, who.token);
    must(`${who.label} joins`, r.status === 200, describe(r));
  }

  console.log('\n--- Step 2: access and body validation (athlete1 is on day 1)');
  const denied = await move(main, main, { toDay: 3 });
  check('a member who is not an admin gets 403', denied.status === 403 && denied.body.success === false, describe(denied));
  const notMember = await move(coach, outsider, { toDay: 3 });
  check('a user who is not a member gets 404', notMember.status === 404 && notMember.body.message === 'User is not enrolled in this program', describe(notMember));
  const invalid: [string, unknown, string][] = [
    ['toDay missing', {}, 'toDay must be an integer'],
    ['toDay a string', { toDay: '3' }, 'toDay must be an integer'],
    ['toDay not an integer', { toDay: 2.5 }, 'toDay must be an integer'],
    ['reason not a string', { toDay: 3, reason: 7 }, 'reason must be a string'],
    [`reason over ${MAX_REASON}`, { toDay: 3, reason: 'a'.repeat(MAX_REASON + 1) }, `reason cannot be longer than ${MAX_REASON} characters`],
    ['dryRun not a boolean', { toDay: 3, dryRun: 'yes' }, 'dryRun must be a boolean'],
    ['toDay = current day', { toDay: 1 }, 'toDay must be greater than the current day'],
    ['toDay 0', { toDay: 0 }, 'toDay must be greater than the current day'],
    ['toDay above durationDays', { toDay: DURATION_DAYS + 1 }, 'toDay cannot be greater than durationDays'],
  ];
  for (const [label, body, message] of invalid) {
    const r = await move(coach, main, body);
    check(`${label}: 400`, isBadRequest(r, message), describe(r));
  }

  console.log('\n--- Step 3: move while the athlete is locked (athlete1 submitted day 1 today)');
  const sub1 = await submit(main, 1);
  must('athlete1 submits day 1 (now on day 2, locked until tomorrow)', sub1.status === 200 && sub1.body.success === true, describe(sub1));
  const dry = await move(coach, main, { toDay: 4, dryRun: true });
  check(
    'dryRun: 200 with counts (2 missed, 0 rest, 0 already completed)',
    dry.status === 200 && dry.body.dryRun === true && dry.body.fromDay === 2 && dry.body.toDay === 4 &&
      dry.body.missedDays === 2 && dry.body.restDaysCompleted === 0 && dry.body.alreadyCompleted === 0,
    describe(dry),
  );
  const dryBad = await move(coach, main, { toDay: 2, dryRun: true });
  check('dryRun runs the same validation (toDay = current day: 400)', isBadRequest(dryBad, 'toDay must be greater than the current day'), describe(dryBad));
  const dryDenied = await move(main, main, { toDay: 4, dryRun: true });
  check('dryRun by a non-admin: 403', dryDenied.status === 403, describe(dryDenied));
  const afterDry = asRecord((await stats(main)).body.data);
  check(
    'dryRun left progress unchanged (day 2, no missed days, no skips)',
    afterDry.currentDayNumber === 2 && JSON.stringify(afterDry.missedDays) === '[]' && JSON.stringify(afterDry.skips) === '[]',
    JSON.stringify(afterDry),
  );
  const done = await move(coach, main, { toDay: 4, reason: ` ${'r'.repeat(MAX_REASON)} ` });
  must('move to day 4: 200 "Moved to day 4"', done.status === 200 && done.body.message === 'Moved to day 4', describe(done));
  check('no dryRun field on a real move', done.body.dryRun === undefined, describe(done));
  const data = asRecord(done.body.data);
  check('data has exactly the progress block fields', JSON.stringify(Object.keys(data).sort()) === JSON.stringify(
    ['currentDayNumber', 'isComplete', 'isRestDay', 'completedDays', 'restDays', 'missedDays', 'nextUnlockAt', 'progressPct', 'followThroughPct', 'missedCount'].sort()), describe(done));
  check('currentDayNumber = 4, completedDays [1], missedDays [2, 3]', data.currentDayNumber === 4 &&
    JSON.stringify(data.completedDays) === '[1]' && JSON.stringify(data.missedDays) === '[2,3]', describe(done));
  check('the lock is kept on the landing day (nextUnlockAt is set)', typeof data.nextUnlockAt === 'string', describe(done));
  const log = asRecord(await stats(main).then((r) => r.body.data)).skips;
  const entry = Array.isArray(log) ? asRecord(log[log.length - 1]) : {};
  check(
    'member stats skips ends with { fromDay 2, toDay 4, by "coach", reason }',
    entry.fromDay === 2 && entry.toDay === 4 && entry.by === 'coach' && entry.reason === 'r'.repeat(MAX_REASON),
    JSON.stringify(log),
  );

  console.log('\n--- Step 4: athlete2 (a normal athlete skip has no by)');
  const athleteSkip = await api(base, 'POST', `/api/programs/${programId}/skip`, { toDay: 2 }, second.token);
  must('athlete2 skips to day 2 (day 1 missed)', athleteSkip.status === 200, describe(athleteSkip));
  const last = await move(coach, second, { toDay: DURATION_DAYS });
  check(`coach moves athlete2 to the last day (${DURATION_DAYS})`, last.status === 200 && asRecord(last.body.data).currentDayNumber === DURATION_DAYS, describe(last));
  const secondLog = asRecord((await stats(second)).body.data).skips;
  const entries = Array.isArray(secondLog) ? secondLog.map(asRecord) : [];
  check('athlete skip entry has no by; coach entry has by "coach"', entries.length === 2 && entries[0].by === undefined && entries[1].by === 'coach', JSON.stringify(secondLog));
  const beyond = await move(coach, second, { toDay: DURATION_DAYS });
  check('moving to the current (last) day again: 400', isBadRequest(beyond, 'toDay must be greater than the current day'), describe(beyond));

  console.log('\nCHECK IN FIREBASE CONSOLE:');
  [
    `document: programs/${programId}/members/${main.uid}`,
    '  skips has 1 entry { fromDay: 2, toDay: 4, by: "coach", reason: 200 x "r" }; no resets field; currentDay = 4; missedDays = [2, 3]',
    `document: users/${main.uid}: programMemberships.${programId} has no skips field; currentDay = 4`,
    `document: programs/${programId}/members/${second.uid}: skips has 2 entries, the first without by, the second { fromDay: 2, toDay: 6, by: "coach" }`,
    'No notification was sent to either athlete',
  ].forEach((line) => console.log(`  ${line}`));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const confirmed = args.includes('--yes');
  const positional = args.filter((a) => !a.startsWith('--'));
  const base = validateBaseUrl(positional[0] ?? process.env.STAGING_API_URL);

  console.log(`Target API: ${base}`);
  const plan = [
    `Log in ${COACH.email} and athlete1-athlete3 @${EMAIL_DOMAIN} (register if missing)`,
    `Coach: create a new timestamped program (${DURATION_DAYS} days, a workout every day); athletes 1 and 2 join`,
    'Non-admin: 403. Non-member: 404. Invalid bodies and out-of-range toDay: 400',
    'athlete1: submit day 1 (locked), dry run move to 4 leaves progress unchanged, coach moves to 4: days 2-3 missed, lock kept, skips entry has by "coach"',
    'athlete2: skips to 2 herself, coach moves to the last day; the athlete entry has no by',
    'Print the Firebase console checks',
  ];
  if (!confirmed) {
    console.log('\nDry run. Would do:');
    plan.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
    console.log('\nRe-run with --yes to proceed.');
    return;
  }

  let newProgramId: string | undefined;
  try {
    await runChecks(base, (id) => {
      newProgramId = id;
    });
  } catch (e: unknown) {
    failures.push('run aborted');
    console.error(`ABORTED: ${e instanceof Error ? e.message : String(e)}`);
  }

  console.log('\n=== Program move check summary ===');
  console.log(`URL:            ${base}`);
  console.log(`Passed:         ${passed}`);
  console.log(`Failed:         ${failures.length}`);
  failures.forEach((f) => console.log(`  - ${f}`));
  console.log(`New program id: ${newProgramId ?? '(not created)'}`);
  console.log('Console checks are manual and are not counted above.');
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
