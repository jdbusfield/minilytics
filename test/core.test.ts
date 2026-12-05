import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { classify } from '../src/shared/sources';
import { AD_RATE, AD_RATE_JOINS, adSourceName, computeAdRates } from '../src/worker/ads';
import { belongsTo, NO_ADS_PROPS, normalizePath, pagePath } from '../src/worker/collect';
import { verifyStandardWebhook } from '../src/worker/lib/crypto';
import { bucketLabels, offsetAt, offsetSegments, resolveRange, resolveSlice, startOfDay, tzOffset } from '../src/worker/lib/time';
import { isBot, parseUA } from '../src/worker/lib/ua';

describe('classify', () => {
  it('maps t.co to X / social', () => {
    expect(classify({ referrerDomain: 't.co' })).toMatchObject({ source: 'X', channel: 'Organic Social' });
  });
  it('maps Google to organic search', () => {
    expect(classify({ referrerDomain: 'google.co.in' })).toMatchObject({ source: 'Google', channel: 'Organic Search' });
  });
  it('recognises AI assistants, including utm_source=chatgpt.com', () => {
    expect(classify({ referrerDomain: null, utmSource: 'chatgpt.com' })).toMatchObject({ source: 'ChatGPT', channel: 'AI' });
  });
  it('lets ref/utm tags win over the referrer', () => {
    expect(classify({ referrerDomain: 'google.com', ref: 'producthunt' })).toMatchObject({ source: 'Product Hunt' });
    expect(classify({ referrerDomain: null, ref: 'my-newsletter-42' })).toMatchObject({ source: 'my-newsletter-42', channel: 'Referral' });
  });
  it('detects paid and email by medium', () => {
    expect(classify({ referrerDomain: 'google.com', utmMedium: 'cpc' }).channel).toBe('Paid');
    expect(classify({ referrerDomain: null, utmSource: 'buttondown', utmMedium: 'email' }).channel).toBe('Email');
  });
  it('falls back to Direct', () => {
    expect(classify({ referrerDomain: null })).toMatchObject({ source: 'Direct/None', channel: 'Direct' });
  });
  it('does not confuse mail.google.com with Google search', () => {
    expect(classify({ referrerDomain: 'mail.google.com' })).toMatchObject({ source: 'Gmail', channel: 'Email' });
  });
});

describe('user agents', () => {
  it('parses common browsers', () => {
    expect(parseUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toEqual({ browser: 'Mobile Safari', os: 'iOS', device: 'Mobile' });
    expect(parseUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0')).toEqual({ browser: 'Edge', os: 'Windows', device: 'Desktop' });
    expect(parseUA('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36').browser).toBe('Chrome');
  });
  it('flags bots', () => {
    expect(isBot('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true);
    expect(isBot('Mozilla/5.0 HeadlessChrome/120')).toBe(true);
    expect(isBot('')).toBe(true);
    expect(isBot('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/129 Safari/537.36')).toBe(false);
  });
});

describe('domains and paths', () => {
  it('accepts subdomains only', () => {
    expect(belongsTo('app.shipkit.dev', 'shipkit.dev')).toBe(true);
    expect(belongsTo('www.shipkit.dev', 'shipkit.dev')).toBe(true);
    expect(belongsTo('evilshipkit.dev', 'shipkit.dev')).toBe(false);
  });
  it('normalises paths', () => {
    expect(normalizePath('/pricing/')).toBe('/pricing');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/caf%C3%A9')).toBe('/café');
  });
  it('keeps only the query params the site named, in its order', () => {
    const u = new URL('https://fanranked.com/leagues/fun/2600118/?day=2026-12-05&view=waivers&tab=league&step=x');
    expect(pagePath(u, 'tab,view')).toBe('/leagues/fun/2600118?tab=league&view=waivers');
    expect(pagePath(u, ' tab , hv ')).toBe('/leagues/fun/2600118?tab=league');
    expect(pagePath(u, 'hv')).toBe('/leagues/fun/2600118');
    expect(pagePath(u)).toBe('/leagues/fun/2600118');
    expect(pagePath(u, 'bad name,tab')).toBe('/leagues/fun/2600118?tab=league');
    expect(pagePath(new URL('https://x.dev/a?tab=r%26d'), 'tab')).toBe('/a?tab=r%26d');
  });
});

describe('time ranges', () => {
  const now = Date.UTC(2026, 9, 23, 12, 0); // 23 Oct 2026 12:00 UTC
  it('computes timezone offsets', () => {
    expect(tzOffset('Asia/Kolkata', now)).toBe(330 * 60_000);
    expect(tzOffset('UTC', now)).toBe(0);
  });
  it('starts "today" at local midnight', () => {
    const r = resolveRange({ period: 'today' }, 'Asia/Kolkata', 0, now);
    expect(r.from).toBe(Date.UTC(2026, 9, 22, 18, 30));
    expect(r.granularity).toBe('hour');
  });
  it('last 30 days covers 30 local days', () => {
    const r = resolveRange({ period: '30d' }, 'UTC', 0, now);
    expect(r.from).toBe(startOfDay(now, 'UTC') - 29 * 86_400_000);
    expect(bucketLabels(r, 0)).toHaveLength(30);
  });
  it('custom ranges include the whole last day', () => {
    const r = resolveRange({ period: 'custom', from: '2026-10-01', to: '2026-10-07' }, 'UTC', 0, now);
    expect(r.to - r.from).toBe(7 * 86_400_000);
  });
  it('weekly buckets start on Monday', () => {
    const r = resolveRange({ period: '30d', granularity: 'week' }, 'UTC', 0, now);
    for (const l of bucketLabels(r, 0)) expect(new Date(l + 'T00:00:00Z').getUTCDay()).toBe(1);
  });
});

describe('slices (a clicked bar or live box)', () => {
  const now = Date.UTC(2026, 10, 13, 20, 10); // 13 Nov 2026 12:10 PM Los Angeles (UTC-8)
  const tz = 'America/Los_Angeles';
  const today = resolveRange({ period: 'today' }, tz, 0, now);
  it('an hour bar is that local hour', () => {
    expect(resolveSlice('hour:2026-11-13T09:00', today, tz, now)).toEqual({ from: Date.UTC(2026, 10, 13, 17), to: Date.UTC(2026, 10, 13, 18), active: false });
  });
  it('the current hour stops at now', () => {
    expect(resolveSlice('hour:2026-11-13T12:00', today, tz, now)?.to).toBe(now);
  });
  it('a bar outside the period gives nothing', () => {
    expect(resolveSlice('hour:2026-11-12T09:00', today, tz, now)).toBeNull();
  });
  it('day, week and month bars use local midnights', () => {
    const r = resolveRange({ period: '90d' }, tz, 0, now);
    expect(resolveSlice('day:2026-11-02', r, tz, now)).toMatchObject({ from: Date.UTC(2026, 10, 2, 8), to: Date.UTC(2026, 10, 3, 8) });
    // The DST change on 1 Nov: October starts at UTC-7.
    expect(resolveSlice('month:2026-10', r, tz, now)).toMatchObject({ from: Date.UTC(2026, 9, 1, 7), to: Date.UTC(2026, 10, 1, 7) });
    expect(resolveSlice('week:2026-11-09', r, tz, now)).toMatchObject({ from: Date.UTC(2026, 10, 9, 8), to: now });
  });
  it('live boxes are the last N minutes, counted by activity', () => {
    expect(resolveSlice('30m', today, tz, now)).toEqual({ from: now - 30 * 60_000, to: now, active: true });
    expect(resolveSlice('5m', today, tz, now)?.from).toBe(now - 5 * 60_000);
  });
  it('ignores junk', () => {
    for (const s of ['', 'hour:2026-11-13', 'day:2026-11-13T09:00', 'month:2026-11-01', 'year:2026', '0m', "day:1' OR 1"]) {
      expect(resolveSlice(s, today, tz, now)).toBeNull();
    }
  });
});

describe('Standard Webhooks (Dodo)', () => {
  const key = Buffer.from('super-secret-key-bytes');
  const secret = 'whsec_' + key.toString('base64');
  const body = '{"type":"payment.succeeded"}';
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', key).update(`msg_1.${ts}.${body}`).digest('base64');
  it('accepts a valid signature (also among several)', async () => {
    expect(await verifyStandardWebhook(secret, { id: 'msg_1', timestamp: ts, signature: `v1,${sig}` }, body)).toBe(true);
    expect(await verifyStandardWebhook(secret, { id: 'msg_1', timestamp: ts, signature: `v1,old v1,${sig}` }, body)).toBe(true);
  });
  it('rejects tampering and stale timestamps', async () => {
    expect(await verifyStandardWebhook(secret, { id: 'msg_1', timestamp: ts, signature: `v1,${sig}` }, body + ' ')).toBe(false);
    expect(await verifyStandardWebhook(secret, { id: 'msg_1', timestamp: String(Number(ts) - 3600), signature: `v1,${sig}` }, body)).toBe(false);
  });
});

describe('ad rate SQL', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE events (site_id TEXT, session_id TEXT, path TEXT, type TEXT, props TEXT);
    CREATE TABLE sessions (site_id TEXT, id TEXT, source TEXT);
    CREATE TABLE ad_rates (site_id TEXT, path TEXT, rate REAL);
    INSERT INTO sessions VALUES ('s', 'v', 'Google');
    INSERT INTO ad_rates VALUES ('s', '*', 1), ('s', '/leagues/fun/1', 3), ('s', 'source:Google', 2);`);
  const rateOf = (path: string, props: string | null) => {
    db.exec('DELETE FROM events');
    db.prepare(`INSERT INTO events VALUES ('s', 'v', ?, 'pageview', ?)`).run(path, props);
    return (db.prepare(`SELECT ${AD_RATE} AS r FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id ${AD_RATE_JOINS}`).get() as { r: number }).r;
  };
  it('prices a tab by its page and source', () => {
    expect(rateOf('/leagues/fun/1?tab=roster', null)).toBe(6);
    expect(rateOf('/leagues/fun/1', null)).toBe(6);
    expect(rateOf('/other', null)).toBe(2);
  });
  it('gives a pageview the site marked ad-free nothing', () => {
    expect(rateOf('/leagues/fun/1?tab=roster', NO_ADS_PROPS)).toBe(0);
    expect(rateOf('/other', NO_ADS_PROPS)).toBe(0);
  });
});

describe('ad rates', () => {
  const v = (path: string, n: number, source = 'Google') => ({ path, source, n });
  const views = [v('/a', 1000), v('/b', 1000), v('/rare', 10)];
  it('prices the whole site at earnings per human pageview', () => {
    expect(computeAdRates(2010, views)?.get('*')).toBeCloseTo(1);
  });
  it('gives busy pages their own rate and pulls quiet pages toward the site rate', () => {
    // The page report adds up to 10% more than the daily total; it's scaled down to match.
    const rates = computeAdRates(2010, views, { earnings: new Map([['/a', 1650], ['/b', 550], ['/rare', 11]]), views })!;
    expect(rates.get('/a')!).toBeGreaterThan(1.3);
    expect(rates.get('/b')!).toBeLessThan(0.6);
    expect(rates.get('/rare')!).toBeCloseTo(1, 1);
  });
  it('prices each traffic source, pooling the ones the network does not name', () => {
    const mixed = [v('/a', 1000, 'Reddit'), v('/a', 1000, 'Direct/None'), v('/a', 50, 'DuckDuckGo')];
    const rates = computeAdRates(2050, mixed, null, { earnings: new Map([['Reddit', 500], ['Direct/None', 1500], ['', 50]]), views: mixed })!;
    const worth = (s: string) => rates.get('*')! * rates.get('source:' + s)!;
    expect(worth('Reddit')).toBeCloseTo(0.55, 1);
    expect(worth('Direct/None')).toBeCloseTo(1.45, 1);
    // The day still adds up to what was paid.
    expect(1000 * worth('Reddit') + 1000 * worth('Direct/None') + 50 * worth('')).toBeCloseTo(2050);
  });
  it('does not mark a page down again for the visitors its source already explains', () => {
    const mixed = [v('/blog', 1000, 'Reddit'), v('/home', 1000, 'Direct/None')];
    const rates = computeAdRates(2000, mixed, { earnings: new Map([['/blog', 500], ['/home', 1500]]), views: mixed }, {
      earnings: new Map([['Reddit', 500], ['Direct/None', 1500]]),
      views: mixed,
    })!;
    expect(rates.get('/blog')! / rates.get('*')!).toBeGreaterThan(0.9);
    expect(rates.get('/home')! / rates.get('*')!).toBeLessThan(1.1);
  });
  it('earns nothing without pageviews to price', () => {
    expect(computeAdRates(500, [], { earnings: new Map([['/a', 500]]), views: [] })).toBeNull();
  });
  it('matches ad network source labels to Minilytics sources', () => {
    expect(['Google Search', 'Direct', 'Reddit', 'Bing', 'ChatGPT', 'Other', 'Esp'].map(adSourceName)).toEqual([
      'Google', 'Direct/None', 'Reddit', 'Bing', 'ChatGPT', '', '',
    ]);
  });
});

describe('clock changes', () => {
  // Last 30 days on Nov 28 2026 in Los Angeles: starts in PDT, clocks go back Nov 1.
  const range = { from: Date.UTC(2026, 9, 30, 7), to: Date.UTC(2026, 10, 28, 19, 18), granularity: 'day' as const };
  const tz = 'America/Los_Angeles';

  it('splits the offset at the change', () => {
    const o = offsetSegments(tz, range.from, range.to);
    expect(Array.isArray(o)).toBe(true);
    expect(offsetAt(o, Date.UTC(2026, 10, 1, 8, 59))).toBe(-7 * 3_600_000);
    expect(offsetAt(o, Date.UTC(2026, 10, 1, 9, 0))).toBe(-8 * 3_600_000);
    expect(offsetSegments(tz, Date.UTC(2026, 10, 10), Date.UTC(2026, 10, 20))).toBe(-8 * 3_600_000);
  });

  it('labels exactly Oct 30 to Nov 28, with no stray Oct 29', () => {
    const labels = bucketLabels(range, offsetSegments(tz, range.from, range.to));
    expect(labels[0]).toBe('2026-10-30');
    expect(labels.at(-1)).toBe('2026-11-28');
    expect(labels).toHaveLength(30);
  });
});
