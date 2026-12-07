/**
 * End-to-end check of the coach day counts (GET /api/programs/:id/day-activity)
 * on a STAGING API, by calling the real HTTP endpoints only.
 * No Firebase credentials, no firebase-admin, no config/firebase import.
 *
 * Safe to re-run: each run creates its own program. Expects the test accounts to
 * use the default timezone (Africa/Cairo). Do not run it across local midnight there.
 *
 * Usage:
 *   yarn check:staging-day-activity <base-url>            dry run (prints what it would do)
 *   yarn check:staging-day-activity <base-url> --yes      actually run
 * The base URL may also come from the STAGING_API_URL env var. Hosts must contain
 * "staging" (or be localhost); api.wodgoat.com is refused.
 */
export {}; // makes this file a module so its names do not clash with other scripts

const TEST_PASSWORD = 'StagingTest#2026'; // obviously fake, staging only
const EMAIL_DOMAIN = 'wodgoat-staging.test';
const DURATION_DAYS = 4;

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
  const [first, second, later] = [await signIn(base, ATHLETES[0]), await signIn(base, ATHLETES[1]), await signIn(base, ATHLETES[2])];

  console.log(`\n--- Step 1: new program (${DURATION_DAYS} days, a workout every day)`);
  const created = await api(base, 'POST', '/api/programs',
    { name: `Day Activity Check ${new Date().toISOString()}`, description: 'Day activity check', durationDays: DURATION_DAYS }, coach.token);
  const program = asRecord(created.body.data);
  must('create program returns 201', created.status === 201 && typeof program.id === 'string', describe(created));
  const programId = String(program.id);
  onProgram(programId);
  const workoutIds = new Map<number, string>();
  for (let day = 1; day <= DURATION_DAYS; day += 1) {
    const r = await api(base, 'POST', `/api/programs/${programId}/workouts`,
      { dayNumber: day, title: `Day ${day}`, wodType: 'raw', wods: [{ name: `Day ${day}`, rawText: '3 rounds of 10 squats' }] }, coach.token);
    const id = asRecord(r.body.data).id;
    must(`create workout day ${day}`, r.status === 201 && typeof id === 'string', describe(r));
    workoutIds.set(day, String(id));
  }
  const activity = (who: Session) => api(base, 'GET', `/api/programs/${programId}/day-activity`, undefined, who.token);
  const expectDays = async (label: string, expected: string) => {
    const r = await activity(coach);
    const days = Array.isArray(r.body.data) ? r.body.data.map(asRecord) : [];
    const actual = days.map((d) => `${d.dayNumber}:${d.current}/${d.completed}/${d.missed}`).join(' ');
    check(`${label} -> "${expected}"`, r.status === 200 && actual === expected, describe(r));
  };

  console.log('\n--- Step 2: counts (day:current/completed/missed)');
  await expectDays('no members yet', '');
  const dayOffset = (days: number) => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T09:00:00.000Z`;
  for (const [who, startDate] of [[first, dayOffset(0)], [second, dayOffset(0)], [later, dayOffset(7)]] as const) {
    const r = await api(base, 'POST', '/api/programs/join', { code: program.joinCode, startDate }, who.token);
    must(`${who.label} joins`, r.status === 200, describe(r));
  }
  await expectDays('two started on day 1, one starting next week is not counted', '1:2/0/0');
  const submitted = await api(base, 'POST', `/api/programs/${programId}/workouts/${workoutIds.get(1)}/submit`,
    { results: [], comment: 'day activity check' }, first.token);
  must('athlete1 submits day 1', submitted.status === 200, describe(submitted));
  await expectDays('athlete1 completed day 1', '1:1/1/0 2:1/0/0');
  const skipped = await api(base, 'POST', `/api/programs/${programId}/skip`, { toDay: 3 }, second.token);
  must('athlete2 skips to day 3', skipped.status === 200, describe(skipped));
  await expectDays('athlete2 missed days 1 and 2', '1:0/1/1 2:1/0/1 3:1/0/0');

  console.log('\n--- Step 3: access');
  const denied = await activity(first);
  check('a member who is not an admin gets 403', denied.status === 403 && denied.body.success === false, describe(denied));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const confirmed = args.includes('--yes');
  const positional = args.filter((a) => !a.startsWith('--'));
  const base = validateBaseUrl(positional[0] ?? process.env.STAGING_API_URL);

  console.log(`Target API: ${base}`);
  const plan = [
    `Log in ${COACH.email} and athlete1-athlete3 @${EMAIL_DOMAIN} (register if missing)`,
    `Coach: create a new timestamped program (${DURATION_DAYS} days)`,
    'athletes join (one starts next week), one submits day 1, one skips to day 3',
    'Check the per-day counts after each step, and 403 for a non-admin',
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

  console.log('\n=== Day activity check summary ===');
  console.log(`URL:            ${base}`);
  console.log(`Passed:         ${passed}`);
  console.log(`Failed:         ${failures.length}`);
  failures.forEach((f) => console.log(`  - ${f}`));
  console.log(`New program id: ${newProgramId ?? '(not created)'}`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
