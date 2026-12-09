import type { Context } from 'hono';
import type { AppEnv, Site } from './env';
import { NO_ADS_PROPS, normalizePath } from './collect';
import { adSeason } from './adSeason';
import { bucketSql, tzOffset, type Offset } from './lib/time';
import { currencyDecimals, siteFromApiKey } from './payments';
import { pageTypeOf, pageTypeSql } from '../shared/pageTypes';
import { findKnownSource } from '../shared/sources';

// Ad revenue (e.g. Raptive, AdSense). The ad network reports a day's earnings the next morning, so:
//  - a reported day is spread over that day's human pageviews by rate, scaled to exactly what was paid;
//  - a day not reported yet (today) is estimated from its human pageviews x their rates.
// A pageview's rate is a base rate x its kind of page's factor x its page's own factor x its traffic
// source's factor x the day's place in the ad year (adSeason.ts), all from recent reported days:
//  - kind of page (shared/pageTypes.ts): an article earns several times a league page, so a page with no
//    history of its own yet (this morning's article) is priced as its kind, not as the site average;
//  - recent days count most (a 7-day half-life inside the last 28 reported days), because rates move
//    through the year and with every change to where ads sit;
//  - a Reddit visitor can be worth a fraction of a direct one on the same page;
//  - a pageview counts as 1 plus its minutes on the page (its visit's time shared over the visit's pages),
//    since ads refresh while someone reads: a 4-minute read earns more than a 5-second bounce.
// Rates are per human pageview *as Minilytics counts them*, so the gap between the ad network's pageview
// count and ours is already priced in.
// A pageview the site marked ad-free (window.minilyticsAdFree: a page with its ads off, a paying member,
// an app view) is worth nothing and stays out of the rates, so turning ads off on a section moves today's
// estimate at once instead of after 28 days of zeros.
// Checked against FanRanked's reported days Nov 9 - Dec 8 2026, each estimated from what was known that
// morning: the typical daily miss went from 21% to 12%, a week's total from 16% to 6%, and the estimate
// stopped running low (11% under on average before). Tried and left out because they did worse on the same
// days: phone vs desktop rates (pages and sources already carry most of it), a discount for visitors outside
// the US, pricing an article's first day lower, fitting all factors together, day of the week.
// Each day's estimate is kept as shown (ad_estimates) when its report first arrives, to keep score.

/** Most recent reported days used to work out the rates. */
const RATE_DAYS = 28;
/** A reported day counts half as much as one this many days newer. */
const HALF_LIFE_DAYS = 7;
/** Pageviews (recency-weighted) a kind of page needs before its own rate outweighs the site's. */
const PRIOR_TYPE_PAGEVIEWS = 300;
/** Pageviews a page needs before its own rate outweighs its kind's. */
const PRIOR_PAGEVIEWS = 50;
/** Pageviews a traffic source needs before its own rate outweighs the average. */
const PRIOR_SOURCE_PAGEVIEWS = 100;
/** What a minute on a page adds to a pageview's weight (1 = a minute counts as much as a pageview). */
const WEIGHT_PER_MINUTE = 1;
/** Visit time counted at most, so a tab left open all day doesn't count as hours of reading. */
const MAX_VISIT_MS = 1_800_000;
/** Days from today the season factor is written for, so an estimate stays right if reports stop for a while. */
const SEASON_DAYS_BACK = 7;
const SEASON_DAYS_AHEAD = 45;
const MAX_DAYS_PER_CALL = 62;
const MAX_PAGES_PER_DAY = 20_000;
const MAX_SOURCES_PER_DAY = 500;
// D1 allows 100 bound parameters per statement.
const ROWS_PER_INSERT = 16;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;
// ad_rates key prefixes. Paths start with '/', so the keys never collide.
/** A traffic source's factor ('source:' alone for every source the network doesn't name). */
const SOURCE_KEY = 'source:';
/** A kind of page's rate (shared/pageTypes.ts), for pages without one of their own. */
const TYPE_KEY = 'type:';
/** A day's season factor (adSeason.ts), 'season:YYYY-MM-DD'. */
const SEASON_KEY = 'season:';

export interface ViewCount {
  path: string;
  source: string;
  n: number;
}

/** Our human pageviews of one page from one source on one day (weighted by time on page, AD_WEIGHT). */
export interface DayViewCount extends ViewCount {
  day: string;
}

/** One reported day: what the network paid, how much it counts (recency), and its season factor. */
export interface RateDay {
  day: string;
  earnings: number;
  weight: number;
  season: number;
}

/** One row of an ad network report (by page or by source): what `key` earned on `day`. */
export interface ReportRow {
  day: string;
  key: string;
  earnings: number;
}

export interface RateInputs {
  /** The page report, matched with our pageviews on the days it covers (it can lag the earnings by a day). */
  pages?: ReportRow[] | null;
  /** The traffic source report, likewise. */
  sources?: ReportRow[] | null;
  /** A path's kind of page; leave out for a site without kinds. */
  typeOf?: ((path: string) => string | null) | null;
}

/** How a key's share of earnings compares with its share of pageviews, pulled toward 1 when it has few. */
const shrunk = (expectedViews: number, views: number, prior: number) => (expectedViews + prior) / (views + prior);

function total(values: Iterable<number>) {
  let t = 0;
  for (const v of values) t += v;
  return t;
}

const add = (m: Map<string, number>, k: string, x: number) => m.set(k, (m.get(k) ?? 0) + x);

/**
 * The ad network's traffic source label as a Minilytics source name ("Google Search" -> "Google",
 * "Direct" -> "Direct/None"), or '' when it names no source we know ("Other").
 */
export function adSourceName(label: string): string {
  const k = label.trim().toLowerCase();
  if (/^\(?direct\)?(\s*\/\s*\(?none\)?)?$/.test(k)) return 'Direct/None';
  return (findKnownSource(k) ?? findKnownSource(k.split(/\s+/)[0]))?.name ?? '';
}

/**
 * Ad rates from reported `days` over `views` (human pageviews by day, page and source). Each day's earnings are
 * divided by its season factor and weighted by recency, its pageviews weighted by recency, so the rates are what
 * a pageview is worth at a season factor of 1 as of lately. Keys: '*' is the base rate per pageview;
 * 'type:<kind>' a kind of page's rate; a path's rate is base x its kind's factor x its own; 'source:<name>' is a
 * source's factor, with 'source:' for every source the network doesn't name. A pageview is worth (path rate,
 * else its kind's, else '*') x (its source's factor, else 'source:', else 1) x its day's season factor. Source
 * factors come first, so a page read mostly by low-paying visitors isn't marked down twice; kinds come before
 * pages, so a page's own factor says how it differs from pages like it. Null when there are no pageviews to price.
 */
export function computeAdRates(days: RateDay[], views: DayViewCount[], { pages, sources, typeOf }: RateInputs = {}): Map<string, number> | null {
  const info = new Map(days.map((d) => [d.day, d]));
  const viewWeight = (day: string) => info.get(day)?.weight ?? 0;
  const earnWeight = (day: string) => {
    const d = info.get(day);
    return d && d.season > 0 ? d.weight / d.season : 0;
  };

  // Traffic sources.
  const sourceFactor = new Map<string, number>();
  const named = new Set(sources?.map((r) => r.key) ?? []);
  const bucket = (source: string) => (named.has(source) ? source : '');
  if (sources?.length) {
    const covered = new Set(sources.map((r) => r.day));
    const earned = new Map<string, number>();
    for (const r of sources) add(earned, r.key, r.earnings * earnWeight(r.day));
    const seen = new Map<string, number>();
    for (const v of views) if (covered.has(v.day)) add(seen, bucket(v.source), v.n * viewWeight(v.day));
    const e = total(earned.values());
    const n = total(seen.values());
    if (e > 0 && n > 0) for (const [s, x] of earned) sourceFactor.set(s, shrunk((x * n) / e, seen.get(s) ?? 0, PRIOR_SOURCE_PAGEVIEWS));
  }
  const factorOf = (source: string) => sourceFactor.get(bucket(source)) ?? 1;

  // Kinds of page, then pages within their kind: each compares its earnings with its pageviews weighted by
  // where they came from.
  const kind = (path: string) => (typeOf ? typeOf(path) : null);
  const typeFactor = new Map<string, number>();
  const pageFactor = new Map<string, number>();
  if (pages?.length) {
    const covered = new Set(pages.map((r) => r.day));
    const pageEarned = new Map<string, number>();
    const typeEarned = new Map<string, number>();
    for (const r of pages) {
      const x = r.earnings * earnWeight(r.day);
      add(pageEarned, r.key, x);
      const t = kind(r.key);
      if (t) add(typeEarned, t, x);
    }
    const pageSeen = new Map<string, number>();
    const typeSeen = new Map<string, number>();
    for (const v of views) {
      if (!covered.has(v.day)) continue;
      const x = v.n * factorOf(v.source) * viewWeight(v.day);
      add(pageSeen, v.path, x);
      const t = kind(v.path);
      if (t) add(typeSeen, t, x);
    }
    const e = total(pageEarned.values());
    const n = total(pageSeen.values());
    if (e > 0 && n > 0) {
      for (const [t, x] of typeSeen) typeFactor.set(t, shrunk(((typeEarned.get(t) ?? 0) * n) / e, x, PRIOR_TYPE_PAGEVIEWS));
      for (const [path, x] of pageSeen) {
        const t = typeFactor.get(kind(path) ?? '') ?? 1;
        pageFactor.set(path, shrunk(((pageEarned.get(path) ?? 0) * n) / e / t, x, PRIOR_PAGEVIEWS));
      }
    }
  }
  const pathFactor = (path: string) => (typeFactor.get(kind(path) ?? '') ?? 1) * (pageFactor.get(path) ?? 1);

  let earnings = 0;
  for (const d of days) earnings += d.earnings * earnWeight(d.day);
  let expected = 0;
  for (const v of views) expected += v.n * viewWeight(v.day) * pathFactor(v.path) * factorOf(v.source);
  if (!expected) return null;
  const base = earnings / expected;
  const rates = new Map([['*', base]]);
  for (const [t, f] of typeFactor) rates.set(TYPE_KEY + t, base * f);
  for (const path of pageFactor.keys()) rates.set(path, base * pathFactor(path));
  for (const [s, f] of sourceFactor) rates.set(SOURCE_KEY + s, f);
  return rates;
}

/** Human pageviews (events `e` joined to sessions `s`); `joins` adds tables before the WHERE. Binds the site id. */
const humanViews = (joins = '') => `events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id ${joins}
  WHERE e.site_id = ? AND e.type = 'pageview' AND s.human = 1`;

/** A pageview that could have shown ads (the site did not mark it ad-free); on events `e`. */
export const AD_SHOWN = `COALESCE(e.props, '') <> '${NO_ADS_PROPS}'`;

/**
 * A pageview's page as the ad network knows it: its path without the params data-path-params keeps
 * (`/leagues/fun/1?tab=roster` is `/leagues/fun/1`), since the network reports paths alone. On events `e`.
 */
export const AD_PATH = `CASE WHEN instr(e.path, '?') > 0 THEN substr(e.path, 1, instr(e.path, '?') - 1) ELSE e.path END`;

/**
 * A pageview's weight: 1 plus its minutes on the page, its visit's time shared evenly over the visit's pages
 * (Minilytics times visits, not single pages). On events `e` joined to sessions `s`.
 */
export const AD_WEIGHT = `(1 + ${WEIGHT_PER_MINUTE} * MIN(s.duration, ${MAX_VISIT_MS}) / MAX(s.pageviews, 1) / 60000.0)`;

/**
 * Each pageview's ad rate, on events `e` joined to sessions `s`: `joins` goes after the FROM, `rate` is the
 * value. Its page's rate (else its kind's, else the base one) x its source's factor (else the rest's, else 1)
 * x its day's season factor x its weight (AD_WEIGHT), or 0 when the page showed no ads. `offset` cuts days as the dashboard does.
 */
export function adRateSql(site: Pick<Site, 'domain'>, offset: Offset): { joins: string; rate: string } {
  const day = bucketSql('e.ts', 'day', offset);
  const joins = `JOIN ad_rates w ON w.site_id = e.site_id AND w.path = '*'
  LEFT JOIN ad_rates r ON r.site_id = e.site_id AND r.path = ${AD_PATH}
  LEFT JOIN ad_rates m ON m.site_id = e.site_id AND m.path = '${SOURCE_KEY}' || s.source
  LEFT JOIN ad_rates o ON o.site_id = e.site_id AND o.path = '${SOURCE_KEY}'
  LEFT JOIN ad_rates z ON z.site_id = e.site_id AND z.path = '${SEASON_KEY}' || ${day}`;
  // COALESCE stops at the first value, so the kind is only worked out for pages without a rate of their own.
  const kind = pageTypeSql(site.domain, `(${AD_PATH})`);
  const page = kind
    ? `COALESCE(r.rate, (SELECT t.rate FROM ad_rates t WHERE t.site_id = e.site_id AND t.path = '${TYPE_KEY}' || ${kind}), w.rate)`
    : 'COALESCE(r.rate, w.rate)';
  return { joins, rate: `CASE WHEN ${AD_SHOWN} THEN ${AD_WEIGHT} * ${page} * COALESCE(m.rate, o.rate, 1) * COALESCE(z.rate, 1) ELSE 0 END` };
}

/**
 * Added after the first ad revenue release; created on use so existing installs need no migration
 * (same as migrations/0006_ad_sources.sql).
 */
export const adSourcesTable = (db: D1Database) =>
  db.prepare(`CREATE TABLE IF NOT EXISTS ad_sources (
    site_id TEXT NOT NULL, day TEXT NOT NULL, source TEXT NOT NULL, earnings REAL NOT NULL, pageviews INTEGER NOT NULL,
    PRIMARY KEY (site_id, day, source))`);

/** Each day's estimate as the dashboard showed it, kept when the day's report first arrives. Created on use. */
export const adEstimatesTable = (db: D1Database) =>
  db.prepare(`CREATE TABLE IF NOT EXISTS ad_estimates (
    site_id TEXT NOT NULL, day TEXT NOT NULL, est REAL NOT NULL, made_at INTEGER NOT NULL, PRIMARY KEY (site_id, day))`);

/**
 * Keeps the estimate for each of `days` not reported before, priced by the rates in force while it happened (call
 * before saving the report and recomputing the rates), so how far off the estimates run can be measured later.
 */
export async function freezeEstimates(db: D1Database, site: Site, days: string[], now = Date.now()): Promise<number> {
  if (!days.length) return 0;
  const offset = tzOffset(site.timezone);
  const day = bucketSql('e.ts', 'day', offset);
  const ad = adRateSql(site, offset);
  const sorted = [...days].sort();
  await adEstimatesTable(db).run();
  const res = await db
    .prepare(
      `SELECT ${day} AS day, SUM(${ad.rate}) AS est
       FROM ${humanViews(ad.joins)} AND e.ts >= ? AND e.ts < ? AND ${day} IN (${sorted.map(() => '?').join(', ')})
         AND ${day} NOT IN (SELECT day FROM ad_days WHERE site_id = ?)
       GROUP BY 1`,
    )
    .bind(site.id, dayStart(sorted[0], offset), dayStart(sorted[sorted.length - 1], offset) + DAY, ...sorted, site.id)
    .all<{ day: string; est: number }>();
  if (!res.results.length) return 0;
  await db.batch(
    res.results.map((r) =>
      db.prepare('INSERT OR IGNORE INTO ad_estimates (site_id, day, est, made_at) VALUES (?, ?, ?, ?)').bind(site.id, r.day, r.est, now),
    ),
  );
  return res.results.length;
}

/** Midnight of a YYYY-MM-DD day, using one fixed offset (the same one the day SQL uses). */
const dayStart = (day: string, offset: number) => Date.parse(day + 'T00:00:00Z') - offset;
const shiftDay = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);

/** Rebuilds ad_rates from the latest reported days, then each reported day's `est`. Returns how many pages got a rate. */
export async function recomputeAdRates(db: D1Database, site: Site, now = Date.now()): Promise<number> {
  const offset = tzOffset(site.timezone);
  const day = bucketSql('e.ts', 'day', offset);
  const typeOf = (path: string) => pageTypeOf(site.domain, path);
  const ad = adRateSql(site, offset);

  // The first day with human visits was only partly tracked; pricing it would overstate the rate.
  const first = await db
    .prepare(`SELECT MIN(started_at) AS t FROM sessions WHERE site_id = ? AND human = 1`)
    .bind(site.id)
    .first<{ t: number | null }>();
  if (!first?.t) return 0;
  const firstFullDay = new Date(first.t + offset + DAY).toISOString().slice(0, 10);

  const window = (
    await db
      .prepare(`SELECT day, earnings FROM ad_days WHERE site_id = ? AND day >= ? ORDER BY day DESC LIMIT ?`)
      .bind(site.id, firstFullDay, RATE_DAYS)
      .all<{ day: string; earnings: number }>()
  ).results;

  const stmts: D1PreparedStatement[] = [db.prepare('DELETE FROM ad_rates WHERE site_id = ?').bind(site.id)];
  let rates: Map<string, number> | null = null;
  if (window.length) {
    const from = window[window.length - 1].day;
    const newest = window[0].day;
    const inWindow = `IN (SELECT day FROM ad_days WHERE site_id = ? AND day >= ? ORDER BY day DESC LIMIT ${RATE_DAYS})`;
    const [views, pages, sources] = await db.batch([
      db
        .prepare(
          `SELECT ${day} AS day, ${AD_PATH} AS path, s.source AS source, SUM(${AD_WEIGHT}) AS n
           FROM ${humanViews()} AND ${AD_SHOWN} AND e.ts >= ? AND ${day} ${inWindow} GROUP BY 1, 2, 3`,
        )
        .bind(site.id, dayStart(from, offset), site.id, firstFullDay),
      db.prepare(`SELECT day, path AS key, earnings FROM ad_pages WHERE site_id = ? AND day ${inWindow}`).bind(site.id, site.id, firstFullDay),
      db.prepare(`SELECT day, source AS key, earnings FROM ad_sources WHERE site_id = ? AND day ${inWindow}`).bind(site.id, site.id, firstFullDay),
    ]);
    const days = window.map((d) => ({
      day: d.day,
      earnings: d.earnings,
      weight: Math.pow(0.5, daysBetween(d.day, newest) / HALF_LIFE_DAYS),
      season: adSeason(d.day),
    }));
    rates = computeAdRates(days, views.results as DayViewCount[], {
      pages: pages.results as ReportRow[],
      sources: sources.results as ReportRow[],
      typeOf,
    });
  }
  if (!rates) {
    // No fully tracked day reported yet (e.g. the morning after setup): price by the ad network's own
    // pageviews until there is one. Usually a bit low, since Minilytics counts fewer pageviews.
    const [days, pages] = await db.batch([
      db.prepare(`SELECT SUM(earnings) AS e FROM ad_days WHERE site_id = ? AND day IN (SELECT day FROM ad_pages WHERE site_id = ?)`).bind(site.id, site.id),
      db.prepare(`SELECT path, SUM(earnings) AS e, SUM(pageviews) AS n FROM ad_pages WHERE site_id = ? GROUP BY path`).bind(site.id),
    ]);
    const network = pages.results as { path: string; e: number; n: number }[];
    const all = 'all';
    rates = computeAdRates(
      [{ day: all, earnings: (days.results[0] as { e: number | null } | undefined)?.e ?? 0, weight: 1, season: 1 }],
      network.map((r) => ({ day: all, path: r.path, source: '', n: r.n })),
      { pages: network.map((r) => ({ day: all, key: r.path, earnings: r.e })), typeOf },
    );
  }
  const rows = [...(rates ?? [])];
  if (rates) {
    // Today's place in the ad year, and the days around it, for estimates until the next report.
    const today = new Date(now + offset).toISOString().slice(0, 10);
    for (let i = -SEASON_DAYS_BACK; i <= SEASON_DAYS_AHEAD; i++) {
      const d = shiftDay(today, i);
      rows.push([SEASON_KEY + d, adSeason(d)]);
    }
  }
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + ROWS_PER_INSERT);
    stmts.push(
      db
        .prepare(`INSERT INTO ad_rates (site_id, path, rate) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`)
        .bind(...chunk.flatMap(([path, rate]) => [site.id, path, rate])),
    );
  }

  // What the rates predict for each reported day; the dashboard scales by earnings / est.
  stmts.push(db.prepare('UPDATE ad_days SET est = 0 WHERE site_id = ?').bind(site.id));
  await db.batch(stmts);
  if (!rates) return 0;
  const est = await db
    .prepare(
      `SELECT ${day} AS day, SUM(${ad.rate}) AS est
       FROM ${humanViews(ad.joins)} AND e.ts >= ? AND ${day} IN (SELECT day FROM ad_days WHERE site_id = ?)
       GROUP BY 1`,
    )
    .bind(site.id, dayStart(firstFullDay, offset) - DAY, site.id)
    .all<{ day: string; est: number }>();
  if (est.results.length) {
    await db.batch(
      est.results.map((r) => db.prepare('UPDATE ad_days SET est = ? WHERE site_id = ? AND day = ?').bind(r.est, site.id, r.day)),
    );
  }
  return rows.filter(([k]) => k.startsWith('/')).length;
}

interface AdRowInput {
  key: string;
  earnings: number;
  pageviews: number;
}

/** Sums a day's report rows by key; rows without a string `field`, or whose key comes out null, are skipped. */
function sumReport(rows: unknown[], field: string, key: (raw: string) => string | null, minor: number): AdRowInput[] {
  const byKey = new Map<string, AdRowInput>();
  for (const p of rows as Record<string, unknown>[]) {
    const raw = p?.[field];
    if (typeof raw !== 'string') continue;
    const k = key(raw);
    if (k === null) continue;
    const row = byKey.get(k) ?? { key: k, earnings: 0, pageviews: 0 };
    row.earnings += Math.max(0, Number(p.earnings) || 0) * minor;
    row.pageviews += Math.max(0, Math.round(Number(p.pageviews) || 0));
    byKey.set(k, row);
  }
  return [...byKey.values()];
}

/** Replaces one day's rows of a report table (ad_pages or ad_sources). */
function replaceDay(db: D1Database, site: Site, table: 'ad_pages' | 'ad_sources', col: 'path' | 'source', day: string, rows: AdRowInput[]) {
  const stmts = [db.prepare(`DELETE FROM ${table} WHERE site_id = ? AND day = ?`).bind(site.id, day)];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + ROWS_PER_INSERT);
    stmts.push(
      db
        .prepare(`INSERT INTO ${table} (site_id, day, ${col}, earnings, pageviews) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}`)
        .bind(...chunk.flatMap((r) => [site.id, day, r.key, r.earnings, r.pageviews])),
    );
  }
  return stmts;
}

/**
 * Ad network earnings, sent by the site's backend once the network reports a day.
 * POST /api/v1/ad-revenue  Authorization: Bearer <site api key>
 * { "days": [{ "date": "2026-10-25", "earnings": 41.27,
 *              "pages": [{ "path": "/blog/some-post", "earnings": 3.10, "pageviews": 220 }],
 *              "sources": [{ "source": "Google Search", "earnings": 12.40, "pageviews": 900 }] }] }
 * Amounts are in major units (dollars). Sending a day again replaces it; leave out `pages` or `sources` to
 * keep that day's report (e.g. while the network's traffic numbers for it are still partial).
 */
export async function handleAdRevenueApi(c: Context<AppEnv>) {
  const site = await siteFromApiKey(c);
  if (!site) return c.json({ error: 'invalid api key' }, 401);
  const b = await c.req.json<{ days?: unknown }>().catch(() => null);
  const days = Array.isArray(b?.days) ? (b.days as Record<string, unknown>[]) : null;
  if (!days?.length || days.length > MAX_DAYS_PER_CALL) {
    return c.json({ error: `days must be a list of 1 to ${MAX_DAYS_PER_CALL} { date, earnings, pages?, sources? }` }, 400);
  }
  const minor = 10 ** currencyDecimals(site.currency);
  const db = c.env.DB;
  const stmts: D1PreparedStatement[] = [adSourcesTable(db)];
  let pageRows = 0;
  let sourceRows = 0;
  for (const d of days) {
    const earnings = Number(d?.earnings);
    if (typeof d?.date !== 'string' || !DAY_RE.test(d.date) || !Number.isFinite(earnings) || earnings < 0) {
      return c.json({ error: 'each day needs date (YYYY-MM-DD) and earnings (a number, e.g. 41.27)' }, 400);
    }
    stmts.push(
      db
        .prepare(
          `INSERT INTO ad_days (site_id, day, earnings) VALUES (?, ?, ?)
           ON CONFLICT (site_id, day) DO UPDATE SET earnings = excluded.earnings`,
        )
        .bind(site.id, d.date, earnings * minor),
    );
    if (Array.isArray(d.pages)) {
      // Same path rules as the tracker, so pages line up with pageviews.
      const rows = sumReport(d.pages.slice(0, MAX_PAGES_PER_DAY), 'path', (p) => normalizePath(p.split(/[?#]/)[0]), minor);
      pageRows += rows.length;
      stmts.push(...replaceDay(db, site, 'ad_pages', 'path', d.date, rows));
    }
    if (Array.isArray(d.sources)) {
      const rows = sumReport(d.sources.slice(0, MAX_SOURCES_PER_DAY), 'source', adSourceName, minor);
      sourceRows += rows.length;
      stmts.push(...replaceDay(db, site, 'ad_sources', 'source', d.date, rows));
    }
  }
  // Score first: what the dashboard showed for newly reported days, before the report moves the rates.
  await freezeEstimates(db, site, days.map((d) => d.date as string)).catch((err) => console.error('ad estimates', err));
  await db.batch(stmts);
  const pricedPages = await recomputeAdRates(db, site);
  return c.json({ ok: true, days: days.length, pages: pageRows, sources: sourceRows, priced_pages: pricedPages });
}
