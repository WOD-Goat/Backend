/**
 * Pure checks of the notification campaign staging check: which API it may talk
 * to, and the invalid-input cases. No network, no env access.
 */
import { UsageError, parseArgs } from '../programMigration/args';

export const CAMPAIGN_CHECK_USAGE =
  'Usage: yarn check:campaigns <base-url> [--i-know-this-is-staging]\n' +
  'Env: ADMIN_EMAIL, ADMIN_PASSWORD (staging admin), STAGING_API_HOSTS (comma separated allowed hosts, optional),\n' +
  '     STAGING_API_URL (used when no base url argument is given)';

export const PRODUCTION_HOSTS: readonly string[] = ['api.wodgoat.com', 'wodgoat.com', 'www.wodgoat.com'];

export function parseCampaignCheckArgs(argv: readonly string[]): { baseUrl?: string; confirmedStaging: boolean } {
  // The optional first positional argument is the base URL; the rest are flags.
  const first = argv[0];
  const hasUrl = first !== undefined && !first.startsWith('--');
  const args = parseArgs(hasUrl ? argv.slice(1) : argv, { flags: ['i-know-this-is-staging'], values: [] });
  return { baseUrl: hasUrl ? first : undefined, confirmedStaging: args.flags.has('i-know-this-is-staging') };
}

export function parseAllowedHosts(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== '');
}

/**
 * Returns the origin the script may call, or throws. Production is always
 * refused. With STAGING_API_HOSTS set the host must be listed; with it empty the
 * explicit --i-know-this-is-staging flag is required.
 */
export function checkBaseUrl(input: {
  raw: string | undefined;
  allowedHosts: readonly string[];
  confirmedStaging: boolean;
}): string {
  const { raw, allowedHosts, confirmedStaging } = input;
  if (!raw) throw new UsageError('No API URL. Pass it as the first argument or set STAGING_API_URL.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`Invalid URL: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  if (PRODUCTION_HOSTS.includes(host) || (host.endsWith('.wodgoat.com') && host.startsWith('api.'))) {
    throw new Error(`Refusing to run against the production API (${host}).`);
  }
  if (allowedHosts.some((h) => PRODUCTION_HOSTS.includes(h))) {
    throw new Error('STAGING_API_HOSTS lists a production host. Refusing.');
  }
  const isLocal = host === 'localhost' || host === '127.0.0.1';
  if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
    throw new Error('URL must be https (http is only allowed for localhost).');
  }
  if (allowedHosts.length > 0) {
    if (!allowedHosts.includes(host)) throw new Error(`Host "${host}" is not in STAGING_API_HOSTS. Refusing.`);
  } else if (!confirmedStaging) {
    throw new Error('STAGING_API_HOSTS is empty: pass --i-know-this-is-staging to confirm this host is staging.');
  }
  return url.origin;
}

export interface InvalidCase {
  name: string;
  body: Record<string, unknown>;
  /** Expected error code, when the spec gives one. */
  code?: string;
}

const VALID_TITLE = 'Check';
const VALID_BODY = 'Staging check, never sent.';

/** Invalid create requests (plan section 6, step 2). Every one must be a 400. */
export function invalidCases(): InvalidCase[] {
  const msg = { title: VALID_TITLE, body: VALID_BODY };
  return [
    { name: 'no audience', body: { ...msg }, code: 'INVALID_AUDIENCE' },
    { name: 'audience "all"', body: { ...msg, audience: 'all' }, code: 'INVALID_AUDIENCE' },
    { name: 'audience type "all"', body: { ...msg, audience: { type: 'all' } }, code: 'INVALID_AUDIENCE' },
    { name: 'empty userIds', body: { ...msg, audience: { type: 'users', userIds: [] } }, code: 'INVALID_AUDIENCE' },
    { name: 'non-string ids', body: { ...msg, audience: { type: 'users', userIds: [1, null] } }, code: 'INVALID_AUDIENCE' },
    {
      name: '501 ids',
      body: { ...msg, audience: { type: 'users', userIds: Array.from({ length: 501 }, (_, i) => `checkid${i}`) } },
      code: 'INVALID_AUDIENCE',
    },
    {
      name: 'unknown id',
      body: { ...msg, audience: { type: 'users', userIds: ['doesNotExist0000000000'] } },
      code: 'UNKNOWN_USERS',
    },
    {
      name: 'long title',
      body: { title: 'x'.repeat(66), body: VALID_BODY, audience: { type: 'everyone' } },
      code: 'INVALID_MESSAGE',
    },
  ];
}

export const GROUP_AUDIENCES = ['everyone', 'free', 'athlete_pro', 'coaches', 'athletes'] as const;
