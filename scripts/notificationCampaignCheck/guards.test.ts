import { describe, expect, it } from 'vitest';
import { UsageError } from '../programMigration/args';
import { GROUP_AUDIENCES, checkBaseUrl, invalidCases, parseAllowedHosts, parseCampaignCheckArgs } from './guards';

const ok = { allowedHosts: [] as string[], confirmedStaging: true };

describe('checkBaseUrl', () => {
  it('refuses production even with the flag or in the allowed list', () => {
    expect(() => checkBaseUrl({ raw: 'https://api.wodgoat.com', ...ok })).toThrow(/production/);
    expect(() => checkBaseUrl({ raw: 'https://API.wodgoat.com/x', ...ok })).toThrow(/production/);
    expect(() =>
      checkBaseUrl({ raw: 'https://api.wodgoat.com', allowedHosts: ['api.wodgoat.com'], confirmedStaging: true }),
    ).toThrow();
    expect(() =>
      checkBaseUrl({ raw: 'https://x.example.com', allowedHosts: ['api.wodgoat.com'], confirmedStaging: true }),
    ).toThrow(/production/);
  });
  it('needs the flag when no hosts are configured', () => {
    expect(() => checkBaseUrl({ raw: 'https://stg.example.com', allowedHosts: [], confirmedStaging: false })).toThrow(
      /--i-know-this-is-staging/,
    );
    expect(checkBaseUrl({ raw: 'https://stg.example.com/api', ...ok })).toBe('https://stg.example.com');
  });
  it('requires the host to be listed when hosts are configured', () => {
    const allowedHosts = ['stg.example.com'];
    expect(checkBaseUrl({ raw: 'https://stg.example.com', allowedHosts, confirmedStaging: false })).toBe(
      'https://stg.example.com',
    );
    expect(() => checkBaseUrl({ raw: 'https://other.example.com', allowedHosts, confirmedStaging: true })).toThrow(
      /not in STAGING_API_HOSTS/,
    );
  });
  it('rejects missing, invalid and plain http urls', () => {
    expect(() => checkBaseUrl({ raw: undefined, ...ok })).toThrow(UsageError);
    expect(() => checkBaseUrl({ raw: 'nope', ...ok })).toThrow(UsageError);
    expect(() => checkBaseUrl({ raw: 'http://stg.example.com', ...ok })).toThrow(/https/);
    expect(checkBaseUrl({ raw: 'http://localhost:3000', ...ok })).toBe('http://localhost:3000');
  });
});

describe('args and hosts', () => {
  it('parses url and flag', () => {
    expect(parseCampaignCheckArgs(['https://a.b', '--i-know-this-is-staging'])).toEqual({
      baseUrl: 'https://a.b',
      confirmedStaging: true,
    });
    expect(parseCampaignCheckArgs([])).toEqual({ baseUrl: undefined, confirmedStaging: false });
    expect(() => parseCampaignCheckArgs(['https://a.b', '--send'])).toThrow(UsageError);
  });
  it('parses allowed hosts', () => {
    expect(parseAllowedHosts(' A.com, b.com ,')).toEqual(['a.com', 'b.com']);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });
});

describe('cases', () => {
  it('covers the plan cases', () => {
    const cases = invalidCases();
    expect(cases.map((c) => c.name)).toEqual(
      expect.arrayContaining(['no audience', 'empty userIds', 'non-string ids', '501 ids', 'unknown id', 'long title']),
    );
    const big = cases.find((c) => c.name === '501 ids')!;
    expect((big.body.audience as { userIds: string[] }).userIds).toHaveLength(501);
    expect(GROUP_AUDIENCES).toHaveLength(5);
  });
});
