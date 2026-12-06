/**
 * Safe staging check of admin notification campaigns (plan section 6, step 0 and 2),
 * through the real HTTP API only. It NEVER sends: it has no call to /send or
 * /continue. It checks that invalid create requests are 400 and write nothing,
 * then creates DRAFT previews for each group audience and prints the deliverable
 * recipients (uid and email, never tokens). Drafts expire after 15 minutes.
 *
 * Admin credentials come from ADMIN_EMAIL / ADMIN_PASSWORD (the staging admin)
 * and are never printed.
 *
 * Usage: yarn check:campaigns <base-url> [--i-know-this-is-staging]
 */
import { UsageError } from './programMigration/args';
import {
  CAMPAIGN_CHECK_USAGE,
  GROUP_AUDIENCES,
  checkBaseUrl,
  invalidCases,
  parseAllowedHosts,
  parseCampaignCheckArgs,
} from './notificationCampaignCheck/guards';

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

async function api(base: string, method: 'GET' | 'POST', path: string, token?: string, body?: unknown): Promise<ApiResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = asRecord(await res.json());
  } catch {
    // non-JSON response
  }
  return { status: res.status, body: parsed };
}

const CAMPAIGNS = '/api/admin/notifications/campaigns';

async function newestCampaignId(base: string, token: string): Promise<string | null> {
  const r = await api(base, 'GET', `${CAMPAIGNS}?limit=1`, token);
  if (r.status !== 200) throw new Error(`List campaigns failed with ${r.status}`);
  const first = asList(r.body.items)[0];
  return first && typeof first.id === 'string' ? first.id : null;
}

async function main(): Promise<void> {
  const { baseUrl, confirmedStaging } = parseCampaignCheckArgs(process.argv.slice(2));
  const base = checkBaseUrl({
    raw: baseUrl ?? process.env.STAGING_API_URL,
    allowedHosts: parseAllowedHosts(process.env.STAGING_API_HOSTS),
    confirmedStaging,
  });
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) throw new UsageError('Set ADMIN_EMAIL and ADMIN_PASSWORD (staging admin).');

  const login = await api(base, 'POST', '/api/admin/login', undefined, { email, password });
  const token = typeof login.body.token === 'string' ? login.body.token : '';
  if (login.status !== 200 || !token) throw new Error(`Admin login failed with ${login.status}`);
  console.log(`Logged in to ${base}. This script never sends.`);

  let failures = 0;
  const check = (ok: boolean, label: string, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` (${detail})` : ''}`);
    if (!ok) failures += 1;
  };

  console.log('\nInvalid input (expect 400, nothing written)');
  for (const c of invalidCases()) {
    const before = await newestCampaignId(base, token);
    const r = await api(base, 'POST', CAMPAIGNS, token, c.body);
    const after = await newestCampaignId(base, token);
    const code = typeof r.body.code === 'string' ? r.body.code : '-';
    const codeOk = c.code === undefined || code === c.code;
    check(r.status === 400 && codeOk && before === after, c.name, `status ${r.status}, code ${code}, written: ${before !== after}`);
  }

  console.log('\nDraft previews per audience (nothing is sent; drafts expire in 15 minutes)');
  for (const type of GROUP_AUDIENCES) {
    const r = await api(base, 'POST', CAMPAIGNS, token, {
      title: 'Staging check',
      body: 'Preview only, never sent.',
      audience: { type },
    });
    const campaign = asRecord(r.body.campaign);
    if (r.status !== 201 || typeof campaign.id !== 'string' || campaign.status !== 'draft') {
      check(false, `preview ${type}`, `status ${r.status}`);
      continue;
    }
    const counts = asRecord(campaign.counts);
    check(true, `preview ${type}`, `campaign ${campaign.id}`);
    console.log(
      `  matched ${counts.matched}, deliverable ${counts.deliverable}, devices ${counts.devices}, excluded ${JSON.stringify(counts.excludedByReason)}`,
    );
    // Page through the frozen included list; fields printed are userId, name and email only.
    let cursor: string | null = null;
    do {
      const q: string = `?kind=included${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await api(base, 'GET', `${CAMPAIGNS}/${campaign.id}/recipients${q}`, token);
      if (page.status !== 200) {
        check(false, `recipients ${type}`, `status ${page.status}`);
        break;
      }
      for (const item of asList(page.body.items)) console.log(`  - ${item.userId}  ${item.email ?? '(no email)'}  ${item.name ?? ''}`);
      cursor = typeof page.body.nextCursor === 'string' ? page.body.nextCursor : null;
    } while (cursor);
  }

  console.log('\nReview the recipients above. Stop if any is not a team account. Sending is done by hand, never by this script.');
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  if (error instanceof UsageError) console.error(`${error.message}\n${CAMPAIGN_CHECK_USAGE}`);
  else console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
