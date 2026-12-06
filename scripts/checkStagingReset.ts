/**
 * End-to-end check of the coach backward reset (POST /api/programs/:id/members/:userId/reset)
 * on a STAGING API, by calling the real HTTP endpoints only.
 * No Firebase credentials, no firebase-admin, no config/firebase import.
 *
 * The stored data (resets log, deleted result docs, submittedBy) is verified in the
 * Firebase console (the lines it prints), like the other staging checks.
 *
 * Safe to re-run: each run creates its own program. Expects the test accounts to
 * use the default timezone (Africa/Cairo). Do not run it across local midnight there.
 *
 * Usage:
 *   yarn check:staging-reset <base-url>                    dry run (prints what it would do)
 *   yarn check:staging-reset <base-url> --yes              actually run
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

async function completedWorkouts(base: string, who: Session): Promise<number> {
  const r = await api(base, 'GET', '/api/users/profile', undefined, who.token);
  if (r.status !== 200) throw new Error(`profile of ${who.label} failed: ${describe(r)}`);
  const value = asRecord(asRecord(r.body.user).statsSummary).completedWorkouts;
  return typeof value === 'number' ? value : 0;
}

async function runChecks(base: string, onProgram: (id: string) => void): Promise<void> {
  console.log('\n--- Accounts');
  const coach = await signIn(base, COACH);
  const [main, rested, outsider] = [await signIn(base, ATHLETES[0]), await signIn(base, ATHLETES[1]), await signIn(base, ATHLETES[2])];

  console.log(`\n--- Step 1: new program (${DURATION_DAYS} days, a workout every day)`);
  const created = await api(
    base,
    'POST',
    '/api/programs',
    { name: `Reset Check ${new Date().toISOString()}`, description: 'Reset check', durationDays: DURATION_DAYS },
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
  const reset = (who: Session, target: Session, body: unknown) =>
    api(base, 'POST', `/api/programs/${programId}/members/${target.uid}/reset`, body, who.token);
  const submit = (who: Session, day: number) =>
    api(base, 'POST', `/api/programs/${programId}/workouts/${workoutIds.get(day)}/submit`, { results: [], comment: `reset check day ${day}` }, who.token);
  const skip = (who: Session, toDay: number) => api(base, 'POST', `/api/programs/${programId}/skip`, { toDay }, who.token);

  for (const who of [main, rested]) {
    const startDate = `${new Date().toISOString().slice(0, 10)}T09:00:00.000Z`; // 09:00 UTC is the same date in Cairo
    const r = await api(base, 'POST', '/api/programs/join', { code: program.joinCode, startDate }, who.token);
    must(`${who.label} joins`, r.status === 200, describe(r));
  }

  console.log('\n--- Step 2: access and body validation (athlete1 is on day 1)');
  const denied = await reset(main, main, { toDay: 1 });
  check('a member who is not an admin gets 403', denied.status === 403 && denied.body.success === false, describe(denied));
  const notMember = await reset(coach, outsider, { toDay: 1 });
  check('a user who is not a member gets 404', notMember.status === 404 && notMember.body.message === 'User is not enrolled in this program', describe(notMember));
  const invalid: [string, unknown, string | undefined][] = [
    ['toDay missing', {}, 'toDay must be an integer'],
    ['toDay a string', { toDay: '1' }, 'toDay must be an integer'],
    ['toDay not an integer', { toDay: 1.5 }, 'toDay must be an integer'],
    ['reason not a string', { toDay: 1, reason: 7 }, 'reason must be a string'],
    [`reason over ${MAX_REASON}`, { toDay: 1, reason: 'a'.repeat(MAX_REASON + 1) }, `reason cannot be longer than ${MAX_REASON} characters`],
    ['dryRun not a boolean', { toDay: 1, dryRun: 'yes' }, 'dryRun must be a boolean'],
    ['toDay 0', { toDay: 0 }, 'toDay must be at least 1'],
    ['toDay = current day', { toDay: 1 }, 'toDay must be less than the current day'],
    ['toDay above current day', { toDay: 4 }, 'toDay must be less than the current day'],
  ];
  for (const [label, body, message] of invalid) {
    const r = await reset(coach, main, body);
    check(`${label}: 400`, isBadRequest(r, message), describe(r));
  }

  console.log('\n--- Step 3: reset over a submitted day (athlete1)');
  const sub1 = await submit(main, 1);
  must('athlete1 submits day 1', sub1.status === 200 && sub1.body.success === true, describe(sub1));
  const skipped = await skip(main, 3);
  must('athlete1 skips to day 3 (day 2 missed)', skipped.status === 200, describe(skipped));
  const before = await completedWorkouts(base, main);
  const dry = await reset(coach, main, { toDay: 1, dryRun: true });
  check(
    'dryRun: 200 with counts and no changes reported as written',
    dry.status === 200 && dry.body.dryRun === true && dry.body.deletedResults === 1 &&
      dry.body.submittedMarksRemoved === 1 && dry.body.fromDay === 3 && dry.body.toDay === 1,
    describe(dry),
  );
  const dryTooFar = await reset(coach, main, { toDay: 3, dryRun: true });
  check('dryRun runs the same validation (toDay = current day: 400)', isBadRequest(dryTooFar, 'toDay must be less than the current day'), describe(dryTooFar));
  const dryDenied = await reset(main, main, { toDay: 1, dryRun: true });
  check('dryRun by a non-admin: 403', dryDenied.status === 403, describe(dryDenied));
  const stats = await api(base, 'GET', `/api/programs/${programId}/members/${main.uid}`, undefined, coach.token);
  const statsData = asRecord(stats.body.data);
  check(
    'dryRun left progress unchanged (day 3, day 1 completed, completedWorkouts same)',
    statsData.currentDayNumber === 3 && JSON.stringify(statsData.completedDays) === '[1]' &&
      (await completedWorkouts(base, main)) === before,
    describe(stats),
  );
  const done = await reset(coach, main, { toDay: 1, reason: ` ${'r'.repeat(MAX_REASON)} ` });
  must('reset to day 1: 200 "Reset to day 1"', done.status === 200 && done.body.message === 'Reset to day 1', describe(done));
  check('deletedResults = 1', done.body.deletedResults === 1, describe(done));
  const data = asRecord(done.body.data);
  const wanted: Record<string, unknown> = {
    currentDayNumber: 1, isComplete: false, isRestDay: false, completedDays: [], restDays: [], missedDays: [],
    nextUnlockAt: null, progressPct: 0, followThroughPct: null, missedCount: 0,
  };
  check('data has exactly the progress block fields', JSON.stringify(Object.keys(data).sort()) === JSON.stringify(Object.keys(wanted).sort()), describe(done));
  for (const [field, value] of Object.entries(wanted)) {
    check(`${field} = ${JSON.stringify(value)}`, JSON.stringify(data[field]) === JSON.stringify(value), `got ${JSON.stringify(data[field])}`);
  }
  check('completedWorkouts decreased by 1', (await completedWorkouts(base, main)) === before - 1);
  const again = await submit(main, 1);
  check('athlete1 can submit day 1 again right away (result and submittedBy were cleared)', again.status === 200 && again.body.success === true, describe(again));
  const second = await reset(coach, main, { toDay: 1 });
  check('a second reset removes the new result too: deletedResults = 1', second.status === 200 && second.body.deletedResults === 1, describe(second));

  console.log('\n--- Step 4: reset over missed days only (athlete2)');
  const jump = await skip(rested, 4);
  must('athlete2 skips to day 4 (days 1-3 missed)', jump.status === 200, describe(jump));
  const partial = await reset(coach, rested, { toDay: 2 });
  const partialData = asRecord(partial.body.data);
  check('reset to day 2: 200, deletedResults = 0', partial.status === 200 && partial.body.deletedResults === 0, describe(partial));
  check('day 1 stays missed, current day 2', JSON.stringify(partialData.missedDays) === '[1]' && partialData.currentDayNumber === 2, describe(partial));
  const stale = await submit(rested, 4);
  check('submitting the old day 4: 409 NOT_CURRENT_DAY', stale.status === 409 && stale.body.code === 'NOT_CURRENT_DAY' && stale.body.currentDay === 2, describe(stale));
  const programGet = await api(base, 'GET', `/api/programs/${programId}/members/${rested.uid}`, undefined, coach.token);
  check('member stats show no reset in skips (skips has 1 entry)', Array.isArray(programGet.body.data && asRecord(programGet.body.data).skips) && (asRecord(programGet.body.data).skips as unknown[]).length === 1, describe(programGet));

  console.log('\nCHECK IN FIREBASE CONSOLE:');
  [
    `document: programs/${programId}/members/${main.uid}`,
    '  resets has 2 entries { fromDay: 3, toDay: 1, by: <coach uid>, reason: 200 x "r" } and { fromDay: 2, toDay: 1 } (no reason)',
    '  skips has 1 entry { fromDay: 1, toDay: 3 }; currentDay = 1, lockedUntil = null, completedDays = [], completedWorkoutIds = []',
    `document: programs/${programId}/workouts/${workoutIds.get(1)}: submittedBy does not contain athlete1; results/${main.uid} does not exist`,
    `document: users/${main.uid}: programMemberships.${programId} has no resets field`,
    `document: programs/${programId}/members/${rested.uid}: resets has 1 entry { fromDay: 4, toDay: 2 }`,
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
    'athlete1: submit day 1, skip to 3, dry run reset leaves progress unchanged, coach resets to 1: 1 result deleted, completedWorkouts - 1, submit day 1 again works',
    'athlete2: skip to 4, coach resets to 2: nothing deleted, day 1 missed, old day 4 gives NOT_CURRENT_DAY',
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

  console.log('\n=== Program reset check summary ===');
  console.log(`URL:            ${base}`);
  console.log(`Passed:         ${passed}`);
  console.log(`Failed:         ${failures.length}`);
  failures.forEach((f) => console.log(`  - ${f}`));
  console.log(`New program id: ${newProgramId ?? '(not created)'}`);
  console.log('Console checks are manual and are not counted above.');
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
