import type { Context } from 'hono';
import type { AppEnv, Site } from './env';
import { bucketLabels, bucketSql, offsetSegments, resolveRange, resolveSlice, startOfDay, type Offset, type Range } from './lib/time';
import { adRateSql } from './ads';
import { currencyDecimals } from './payments';
import { ensureVisitorTraits, visitorTraitsTable } from './traits';
import { sectionMatch } from '../shared/sections';
import { funnelProgress, goalNames, summarizeGoal, type BeforeRow, type FunnelEvent, type FunnelSplit, type FunnelStep, type GoalRow } from './goals';

/** Filters that live on the session row (clicking a row in the dashboard adds one of these). */
const SESSION_FILTERS = [
  'channel',
  'source',
  'referrer_domain',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'ref',
  'country',
  'region',
  'city',
  'browser',
  'os',
  'device',
  'entry_page',
  'exit_page',
  'hostname',
] as const;

export type Filters = Partial<Record<(typeof SESSION_FILTERS)[number] | 'page' | 'goal' | 'section', string>>;

export function parseFilters(raw: string | undefined, domain = ''): Filters {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    const out: Filters = {};
    for (const k of [...SESSION_FILTERS, 'page', 'goal'] as const) {
      if (typeof obj[k] === 'string') out[k] = obj[k].slice(0, 500);
    }
    // Dropped when this site has no such section (the URL keeps it when you switch sites).
    if (typeof obj.section === 'string' && sectionMatch(domain, obj.section)) out.section = obj.section;
    return out;
  } catch {
    return {};
  }
}

/** SQL + params restricting sessions `s` by the dashboard filters (not by time). */
function filterSql({ filters: f, site }: Pick<Ctx, 'filters' | 'site'>): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const k of SESSION_FILTERS) {
    const v = f[k];
    if (v === undefined) continue;
    if (v === '') parts.push(`s.${k} IS NULL`);
    else {
      parts.push(`s.${k} = ?`);
      params.push(v);
    }
  }
  const section = f.section ? sectionMatch(site.domain, f.section) : null;
  if (section) {
    // One JSON parameter, as in visitors(): D1 caps bound parameters at 100.
    parts.push(`${section.exclude ? 'NOT ' : ''}EXISTS (SELECT 1 FROM json_each(?) WHERE COALESCE(s.entry_page, '') GLOB value)`);
    params.push(JSON.stringify(section.patterns));
  }
  if (f.page) {
    parts.push(`EXISTS (SELECT 1 FROM events fe WHERE fe.site_id = s.site_id AND fe.session_id = s.id AND fe.type = 'pageview' AND fe.path = ?)`);
    params.push(f.page);
  }
  if (f.goal) {
    parts.push(`EXISTS (SELECT 1 FROM events fe WHERE fe.site_id = s.site_id AND fe.session_id = s.id AND fe.type = 'goal' AND fe.name = ?)`);
    params.push(f.goal);
  }
  return { sql: parts.length ? ' AND ' + parts.join(' AND ') : '', params };
}

const hasFilters = (f: Filters) => Object.keys(f).length > 0;

interface Ctx {
  db: D1Database;
  site: Site;
  range: Range;
  filters: Filters;
  /** Count only visits with real mouse, touch or key input. Payments ignore this: the money is real either way. */
  humans: boolean;
  offset: Offset;
  /** A live-box slice ("last 30 min"): count visits seen in the window, not only those that started in it. */
  active: boolean;
}

/** filterSql plus the humans-only condition: for anything that counts visits. */
function visitSql(ctx: Ctx) {
  const f = filterSql(ctx);
  return ctx.humans ? { sql: f.sql + ' AND s.human = 1', params: f.params } : f;
}
const visitsNeedSessions = (ctx: Ctx) => ctx.humans || hasFilters(ctx.filters);

export function makeCtx(c: Context<AppEnv>, opts: { slice?: boolean } = {}): Ctx {
  const site = c.get('site');
  const q = c.req.query();
  const period = resolveRange(q, site.timezone, site.created_at);
  // A clicked chart bar or live box narrows the window; the granularity and offset stay the period's.
  const slice = opts.slice === false ? null : resolveSlice(q.slice, period, site.timezone);
  const range = slice ? { ...period, from: slice.from, to: slice.to } : period;
  return {
    db: c.env.DB,
    site,
    range,
    filters: parseFilters(q.filters, site.domain),
    humans: q.humans === '1',
    offset: offsetSegments(site.timezone, period.from - (period.to - period.from), period.to),
    active: slice?.active ?? false,
  };
}

const LIVE_LOOKBACK = 6 * 3_600_000;

function sessionsWhere(ctx: Ctx, from = ctx.range.from, to = ctx.range.to) {
  const f = visitSql(ctx);
  if (ctx.active) {
    // Same rule as the live boxes in overview(): seen in the window, started in the last 6 hours.
    return {
      sql: `s.site_id = ? AND s.started_at > ? AND s.started_at < ? AND s.last_seen_at > ?${f.sql}`,
      params: [ctx.site.id, to - LIVE_LOOKBACK, to, from, ...f.params],
    };
  }
  return {
    sql: `s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

/** Payments in the period; with filters, only those credited to a matching visit. */
function paymentsFrom(ctx: Ctx, from = ctx.range.from, to = ctx.range.to) {
  if (!hasFilters(ctx.filters)) {
    return { sql: `payments p WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?`, params: [ctx.site.id, from, to] };
  }
  const f = filterSql(ctx);
  return {
    sql: `payments p JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id
          WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

const KPI_SQL = (where: string) => `
  SELECT COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, COALESCE(SUM(s.pageviews), 0) AS pageviews,
         COALESCE(SUM(CASE WHEN s.pageviews <= 1 AND s.goals = 0 THEN 1 ELSE 0 END), 0) AS bounces,
         COALESCE(AVG(s.duration), 0) AS avg_duration,
         COALESCE(SUM(s.goals), 0) AS goals,
         COALESCE(SUM(CASE WHEN s.goals > 0 THEN 1 ELSE 0 END), 0) AS goal_visits,
         COUNT(DISTINCT CASE WHEN s.started_at - v.first_seen < 1800000 THEN s.visitor_id END) AS new_visitors
  FROM sessions s LEFT JOIN visitors v ON v.site_id = s.site_id AND v.id = s.visitor_id WHERE ${where}`;

/** Every visit, human or not (the Bot share tile ignores the Hide bots switch). */
const BOT_SQL = (where: string) => `SELECT COUNT(*) AS all_sessions, COALESCE(SUM(s.human), 0) AS human_sessions FROM sessions s WHERE ${where}`;

const REVENUE_SQL = (from: string) => `
  SELECT COALESCE(SUM(p.amount), 0) AS revenue,
         COUNT(DISTINCT CASE WHEN p.kind = 'payment' AND p.renewal = 0 THEN COALESCE(p.visitor_id, p.id) END) AS customers,
         COALESCE(SUM(CASE WHEN p.kind = 'payment' THEN 1 ELSE 0 END), 0) AS payments
  FROM ${from}`;

interface KpiRow {
  visitors: number;
  sessions: number;
  pageviews: number;
  bounces: number;
  avg_duration: number;
  goals: number;
  goal_visits: number;
  new_visitors: number;
}
interface BotRow {
  all_sessions: number;
  human_sessions: number;
}
interface RevRow {
  revenue: number;
  customers: number;
  payments: number;
}
interface AdRow {
  ad_actual: number | null;
  ad_est: number | null;
}

/**
 * Ad revenue credited to the human pageviews of matching visits (see ads.ts), split into days the ad
 * network has reported (`ad_actual`) and days it hasn't yet (`ad_est`). Always humans only: bots earn
 * nothing, and this doesn't move with the Hide bots switch.
 */
function adSql(ctx: Ctx, bucket: string, from: number, to: number) {
  const f = filterSql(ctx);
  const ad = adRateSql(ctx.site, ctx.offset);
  return {
    sql: `SELECT ${bucket} AS b,
            SUM(CASE WHEN a.est > 0 THEN ${ad.rate} * a.earnings / a.est ELSE 0 END) AS ad_actual,
            SUM(CASE WHEN a.day IS NULL THEN ${ad.rate} ELSE 0 END) AS ad_est
          FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
          ${ad.joins}
          LEFT JOIN ad_days a ON a.site_id = e.site_id AND a.day = ${bucketSql('e.ts', 'day', ctx.offset)}
          WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ? AND s.human = 1${f.sql}
          GROUP BY b`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

function kpis(k: KpiRow, r: RevRow, a: AdRow | undefined, b: BotRow) {
  const adActual = Math.round(a?.ad_actual ?? 0);
  const adEst = Math.round(a?.ad_est ?? 0);
  const revenue = r.revenue + adActual + adEst;
  return {
    visitors: k.visitors,
    sessions: k.sessions,
    pageviews: k.pageviews,
    bounceRate: k.sessions ? k.bounces / k.sessions : 0,
    avgDuration: Math.round(k.avg_duration),
    /** Payments plus ad revenue. */
    revenue,
    paymentRevenue: r.revenue,
    adRevenue: adActual + adEst,
    /** The part of adRevenue the ad network hasn't reported yet. */
    adEstimated: adEst,
    payments: r.payments,
    customers: r.customers,
    conversionRate: k.visitors ? r.customers / k.visitors : 0,
    revenuePerVisitor: k.visitors ? revenue / k.visitors : 0,
    pagesPerVisit: k.sessions ? k.pageviews / k.sessions : 0,
    newVisitors: k.new_visitors,
    newShare: k.visitors ? k.new_visitors / k.visitors : 0,
    goals: k.goals,
    goalRate: k.sessions ? k.goal_visits / k.sessions : 0,
    /** Ad money per 1,000 pageviews. */
    adRpm: k.pageviews ? ((adActual + adEst) / k.pageviews) * 1000 : 0,
    botShare: b.all_sessions ? (b.all_sessions - b.human_sessions) / b.all_sessions : 0,
  };
}

/** Top numbers + chart. */
export async function overview(ctx: Ctx) {
  const { db, range, site } = ctx;
  const prevFrom = range.from - (range.to - range.from);
  const cur = sessionsWhere(ctx);
  const prev = sessionsWhere(ctx, prevFrom, range.from);
  const curPay = paymentsFrom(ctx);
  const prevPay = paymentsFrom(ctx, prevFrom, range.from);
  const sb = bucketSql('s.started_at', range.granularity, ctx.offset);
  const pb = bucketSql('p.ts', range.granularity, ctx.offset);
  const now = Date.now();
  const adCur = adSql(ctx, bucketSql('e.ts', range.granularity, ctx.offset), range.from, range.to);
  const adPrev = adSql(ctx, "''", prevFrom, range.from);

  // Bot share counts every visit, whatever the Hide bots switch says (filters still apply).
  const all = sessionsWhere({ ...ctx, humans: false });
  const allPrev = sessionsWhere({ ...ctx, humans: false }, prevFrom, range.from);

  const [k1, k0, r1, r0, online, ts, tr, a1, a0, tb, b1, b0] = await db.batch([
    db.prepare(KPI_SQL(cur.sql)).bind(...cur.params),
    db.prepare(KPI_SQL(prev.sql)).bind(...prev.params),
    db.prepare(REVENUE_SQL(curPay.sql)).bind(...curPay.params),
    db.prepare(REVENUE_SQL(prevPay.sql)).bind(...prevPay.params),
    db
      .prepare(
        `SELECT COUNT(DISTINCT CASE WHEN last_seen_at > ? THEN visitor_id END) AS n5, COUNT(DISTINCT visitor_id) AS n30
         FROM sessions WHERE site_id = ? AND started_at > ? AND last_seen_at > ?${ctx.humans ? ' AND human = 1' : ''}`,
      )
      .bind(now - 5 * 60_000, site.id, now - LIVE_LOOKBACK, now - 30 * 60_000),
    db
      .prepare(
        // A visit counts as a new visitor's when it began within 30 minutes of the visitor's first hit.
        `SELECT ${sb} AS b, COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews,
                SUM(CASE WHEN s.pageviews <= 1 AND s.goals = 0 THEN 1 ELSE 0 END) AS bounces,
                SUM(s.duration) AS duration, SUM(s.goals) AS goals,
                SUM(CASE WHEN s.goals > 0 THEN 1 ELSE 0 END) AS goal_visits,
                COUNT(DISTINCT CASE WHEN s.started_at - v.first_seen < 1800000 THEN s.visitor_id END) AS new_visitors
         FROM sessions s LEFT JOIN visitors v ON v.site_id = s.site_id AND v.id = s.visitor_id
         WHERE ${cur.sql} GROUP BY b`,
      )
      .bind(...cur.params),
    db
      .prepare(
        `SELECT ${pb} AS b, SUM(p.amount) AS revenue, SUM(CASE WHEN p.kind = 'payment' THEN 1 ELSE 0 END) AS payments,
                COUNT(DISTINCT CASE WHEN p.kind = 'payment' AND p.renewal = 0 THEN COALESCE(p.visitor_id, p.id) END) AS customers
         FROM ${curPay.sql} GROUP BY b`,
      )
      .bind(...curPay.params),
    db.prepare(adCur.sql).bind(...adCur.params),
    db.prepare(adPrev.sql).bind(...adPrev.params),
    db.prepare(`SELECT ${sb} AS b, COUNT(*) AS all_sessions, SUM(s.human) AS human_sessions FROM sessions s WHERE ${all.sql} GROUP BY b`).bind(...all.params),
    db.prepare(BOT_SQL(all.sql)).bind(...all.params),
    db.prepare(BOT_SQL(allPrev.sql)).bind(...allPrev.params),
  ]);

  const visitorsBy = new Map((ts.results as any[]).map((r) => [r.b, r]));
  const revenueBy = new Map((tr.results as any[]).map((r) => [r.b, r]));
  const adBy = new Map((a1.results as (AdRow & { b: string })[]).map((r) => [r.b, r]));
  const botsBy = new Map((tb.results as any[]).map((r) => [r.b, r]));
  const adTotal = (a1.results as AdRow[]).reduce<AdRow>(
    (t, r) => ({ ad_actual: (t.ad_actual ?? 0) + (r.ad_actual ?? 0), ad_est: (t.ad_est ?? 0) + (r.ad_est ?? 0) }),
    { ad_actual: 0, ad_est: 0 },
  );
  const labels = bucketLabels(range, ctx.offset);
  // Raw counts per bucket; the dashboard turns them into rates (bounce rate = bounces / sessions, ...)
  // so it can also average them over several buckets.
  const series = labels.map((b) => {
    const v = visitorsBy.get(b);
    const r = revenueBy.get(b);
    const t = botsBy.get(b);
    return {
      bucket: b,
      visitors: v?.visitors ?? 0,
      pageviews: v?.pageviews ?? 0,
      sessions: v?.sessions ?? 0,
      bounces: v?.bounces ?? 0,
      duration: v?.duration ?? 0,
      goals: v?.goals ?? 0,
      goalVisits: v?.goal_visits ?? 0,
      newVisitors: v?.new_visitors ?? 0,
      allSessions: t?.all_sessions ?? 0,
      humanSessions: t?.human_sessions ?? 0,
      revenue: r?.revenue ?? 0,
      payments: r?.payments ?? 0,
      customers: r?.customers ?? 0,
      adActual: Math.round(adBy.get(b)?.ad_actual ?? 0),
      adEst: Math.round(adBy.get(b)?.ad_est ?? 0),
    };
  });

  return {
    range,
    currency: site.currency,
    decimals: currencyDecimals(site.currency),
    current: kpis(k1.results[0] as KpiRow, r1.results[0] as RevRow, adTotal, b1.results[0] as BotRow),
    previous: kpis(k0.results[0] as KpiRow, r0.results[0] as RevRow, a0.results[0] as AdRow | undefined, b0.results[0] as BotRow),
    online: (online.results[0] as { n5: number }).n5,
    online30: (online.results[0] as { n30: number }).n30,
    /** The comparison period starts before tracking did, so its totals (and the % changes) are incomplete. */
    previousPartial: prevFrom < startOfDay(site.created_at, site.timezone),
    series,
  };
}

/** Session dimensions, keyed by the name the dashboard asks for. */
const SESSION_DIMS: Record<string, string> = {
  channel: 's.channel',
  source: 's.source',
  campaign: 's.utm_campaign',
  keyword: 's.utm_term',
  utm_source: 's.utm_source',
  utm_medium: 's.utm_medium',
  utm_content: 's.utm_content',
  ref: 's.ref',
  country: 's.country',
  region: 's.region',
  city: 's.city',
  browser: 's.browser',
  os: 's.os',
  device: 's.device',
  entry_page: 's.entry_page',
  exit_page: 's.exit_page',
  hostname: 's.hostname',
  referrer: 's.referrer',
};

export interface BreakdownRow {
  label: string | null;
  visitors: number;
  pageviews?: number;
  revenue: number;
  customers: number;
  icon?: string | null;
  extra?: string | null;
}

export async function breakdown(ctx: Ctx, dim: string, limit = 100): Promise<BreakdownRow[]> {
  const { db } = ctx;
  const lim = Math.max(1, Math.min(500, limit));

  if (SESSION_DIMS[dim]) {
    const col = SESSION_DIMS[dim];
    const w = sessionsWhere(ctx);
    const pay = paymentsFrom(ctx);
    // Payments need the session columns even without filters.
    const payJoin = hasFilters(ctx.filters)
      ? pay
      : {
          sql: `payments p JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?`,
          params: pay.params,
        };
    const extraCol =
      dim === 'source' ? 'MAX(s.referrer_domain)' : dim === 'region' || dim === 'city' ? 'MAX(s.country)' : 'NULL';
    const ad = adSql(ctx, col, ctx.range.from, ctx.range.to);
    const [v, r, a] = await db.batch([
      db
        .prepare(
          `SELECT ${col} AS label, COUNT(DISTINCT s.visitor_id) AS visitors, SUM(s.pageviews) AS pageviews, ${extraCol} AS extra
           FROM sessions s WHERE ${w.sql} GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...w.params),
      db
        .prepare(
          `SELECT ${col} AS label, SUM(p.amount) AS revenue,
                  COUNT(DISTINCT CASE WHEN p.kind = 'payment' THEN COALESCE(p.visitor_id, p.id) END) AS customers
           FROM ${payJoin.sql} GROUP BY label`,
        )
        .bind(...payJoin.params),
      db.prepare(ad.sql).bind(...ad.params),
    ]);
    return merge(v.results as any[], r.results as any[], a.results as any[]);
  }

  if (dim === 'page') {
    const f = visitSql(ctx);
    const join = visitsNeedSessions(ctx) ? 'JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id' : '';
    const params = [ctx.site.id, ctx.range.from, ctx.range.to, ...f.params];
    const base = `FROM events e ${join} WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ?${f.sql}`;
    const ad = adSql(ctx, 'e.path', ctx.range.from, ctx.range.to);
    const [v, r, a] = await db.batch([
      db
        .prepare(
          `SELECT e.path AS label, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews ${base}
           GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...params),
      // Revenue from customers who viewed the page during the period.
      db
        .prepare(
          `SELECT pv.label, SUM(p.amount) AS revenue, COUNT(DISTINCT p.visitor_id) AS customers
           FROM (SELECT DISTINCT e.path AS label, e.visitor_id ${base}) pv
           JOIN payments p ON p.site_id = ? AND p.visitor_id = pv.visitor_id AND p.ts >= ? AND p.ts < ?
           GROUP BY pv.label`,
        )
        .bind(...params, ctx.site.id, ctx.range.from, ctx.range.to),
      // Plus the ads shown on the page.
      db.prepare(ad.sql).bind(...ad.params),
    ]);
    return merge(v.results as any[], r.results as any[], a.results as any[]);
  }

  if (dim === 'exit_link' || dim === 'goal') {
    const type = dim === 'goal' ? 'goal' : 'outbound';
    const f = visitSql(ctx);
    const join = visitsNeedSessions(ctx) ? 'JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id' : '';
    const params = [ctx.site.id, type, ctx.range.from, ctx.range.to, ...f.params];
    const base = `FROM events e ${join} WHERE e.site_id = ? AND e.type = ? AND e.ts >= ? AND e.ts < ?${f.sql}`;
    const [v, r] = await db.batch([
      db
        .prepare(
          `SELECT e.name AS label, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews ${base}
           GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...params),
      db
        .prepare(
          `SELECT g.label, SUM(p.amount) AS revenue, COUNT(DISTINCT p.visitor_id) AS customers
           FROM (SELECT DISTINCT e.name AS label, e.visitor_id ${base}) g
           JOIN payments p ON p.site_id = ? AND p.visitor_id = g.visitor_id AND p.ts >= ? AND p.ts < ?
           GROUP BY g.label`,
        )
        .bind(...params, ctx.site.id, ctx.range.from, ctx.range.to),
    ]);
    return merge(v.results as any[], r.results as any[]);
  }

  throw new Error(`unknown dimension ${dim}`);
}

/** Visits + payments (+ ad revenue, `{ b: label, ad_actual, ad_est }`) per label. */
function merge(visits: any[], revenue: any[], ads: any[] = []): BreakdownRow[] {
  const rev = new Map(revenue.map((r) => [r.label, r]));
  const ad = new Map(ads.map((r) => [r.b, Math.round((r.ad_actual ?? 0) + (r.ad_est ?? 0))]));
  const rows: BreakdownRow[] = visits.map((v) => ({
    label: v.label,
    visitors: v.visitors,
    pageviews: v.pageviews ?? undefined,
    revenue: (rev.get(v.label)?.revenue ?? 0) + (ad.get(v.label) ?? 0),
    customers: rev.get(v.label)?.customers ?? 0,
    extra: v.extra ?? null,
  }));
  // Sources that made money but had no visits in this period (paid later) still show up.
  const seen = new Set(visits.map((v) => v.label));
  for (const r of revenue) if (!seen.has(r.label)) rows.push({ label: r.label, visitors: 0, revenue: r.revenue, customers: r.customers });
  return rows;
}

/** Customers in the period, with where they came from (the "Journey" tab). */
export async function customers(ctx: Ctx) {
  const { db, site, range } = ctx;
  const f = filterSql(ctx);
  const join = hasFilters(ctx.filters) ? 'JOIN' : 'LEFT JOIN';
  const res = await db
    .prepare(
      `SELECT p.id, p.ts, p.amount, p.currency, p.renewal, p.matched_by, p.email AS pay_email, p.name AS pay_name, p.visitor_id, p.session_id,
              v.first_seen, v.name, v.email, v.user_id,
              s.source, s.channel, s.referrer_domain, s.utm_campaign, s.ref, s.country, s.city, s.device, s.os, s.browser, s.entry_page,
              (SELECT COUNT(*) FROM sessions s2 WHERE s2.site_id = p.site_id AND s2.visitor_id = p.visitor_id AND s2.started_at <= p.ts) AS visits
       FROM payments p
       LEFT JOIN visitors v ON v.site_id = p.site_id AND v.id = p.visitor_id
       ${join} sessions s ON s.site_id = p.site_id AND s.id = p.session_id
       WHERE p.site_id = ? AND p.kind = 'payment' AND p.ts >= ? AND p.ts < ?${f.sql}
       ORDER BY p.ts DESC LIMIT 200`,
    )
    .bind(site.id, range.from, range.to, ...f.params)
    .all();
  return res.results;
}

/** Recent visitors in the period (the "Users" tab). */
// Users tab sort orders. The sort picks which 200 visitors come back, not just their order, so
// "most time" finds the longest visitors in the whole period rather than reshuffling the latest ones.
const VISITOR_SORTS: Record<string, string> = {
  recent: 'last_seen DESC',
  visits: 'sessions DESC, last_seen DESC',
  pages: 'pageviews DESC, last_seen DESC',
  time: 'duration DESC, last_seen DESC',
  spent: 'spent DESC, last_seen DESC',
};
const TOP_PAGES = 3;

// Users tab "who" filter: everyone, people who signed in (identify() sent a user id), or one plan.
function whoSql(who: string): { sql: string; params: string[] } {
  if (who === 'signed_in')
    return { sql: ' AND s.visitor_id IN (SELECT id FROM visitors WHERE site_id = s.site_id AND user_id IS NOT NULL)', params: [] };
  if (who.startsWith('plan:'))
    return { sql: ' AND s.visitor_id IN (SELECT visitor_id FROM visitor_traits WHERE site_id = s.site_id AND plan = ?)', params: [who.slice(5)] };
  return { sql: '', params: [] };
}

export async function visitors(ctx: Ctx, sort = 'recent', who = '') {
  const order = VISITOR_SORTS[sort] ?? VISITOR_SORTS.recent;
  const w = sessionsWhere(ctx);
  const f = whoSql(who);
  await ensureVisitorTraits(ctx.db);
  const res = await ctx.db
    .prepare(
      `SELECT t.*, v.name, v.email, v.user_id, v.first_seen, vt.plan, vt.url AS user_url
       FROM (
         SELECT s.site_id, s.visitor_id, MAX(s.last_seen_at) AS last_seen, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews,
                SUM(s.duration) AS duration, s.source, s.referrer_domain, s.country, s.city, s.device, s.os, s.browser,
                (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.site_id = s.site_id AND p.visitor_id = s.visitor_id) AS spent
         FROM sessions s WHERE ${w.sql}${f.sql} GROUP BY s.visitor_id ORDER BY ${order} LIMIT 200
       ) t LEFT JOIN visitors v ON v.site_id = t.site_id AND v.id = t.visitor_id
       LEFT JOIN visitor_traits vt ON vt.site_id = t.site_id AND vt.visitor_id = t.visitor_id
       ORDER BY ${order}`,
    )
    .bind(...w.params, ...f.params)
    .all<Record<string, unknown> & { visitor_id: string }>();
  const rows = res.results;
  if (!rows.length) return rows;

  // Each visitor's most-viewed pages in the period (same visits as above). The ids go in as one JSON
  // parameter: D1 caps bound parameters at 100.
  const pages = await ctx.db
    .prepare(
      `SELECT e.visitor_id, e.path, COUNT(*) AS views
       FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
       WHERE ${w.sql} AND e.type = 'pageview' AND e.visitor_id IN (SELECT value FROM json_each(?))
       GROUP BY e.visitor_id, e.path ORDER BY views DESC, e.path`,
    )
    .bind(...w.params, JSON.stringify(rows.map((r) => r.visitor_id)))
    .all<{ visitor_id: string; path: string; views: number }>();
  const top = new Map<string, { path: string; views: number }[]>();
  for (const p of pages.results) {
    const list = top.get(p.visitor_id) ?? [];
    if (list.length < TOP_PAGES) list.push({ path: p.path, views: p.views });
    top.set(p.visitor_id, list);
  }
  return rows.map((r) => ({ ...r, top_pages: top.get(r.visitor_id) ?? [] }));
}

/** What the Users tab can filter by: whether anyone signed in, and the plans identify() has reported. */
export async function visitorGroups(db: D1Database, site: Site) {
  await ensureVisitorTraits(db);
  const [s, p] = await db.batch([
    db.prepare('SELECT 1 FROM visitors WHERE site_id = ? AND user_id IS NOT NULL LIMIT 1').bind(site.id),
    db.prepare('SELECT plan, COUNT(*) AS n FROM visitor_traits WHERE site_id = ? AND plan IS NOT NULL GROUP BY plan ORDER BY n DESC LIMIT 20').bind(site.id),
  ]);
  return { signedIn: s.results.length > 0, plans: (p.results as { plan: string }[]).map((r) => r.plan) };
}

/** Everything one visitor did: visits, pages, clicks, payments. */
export async function visitorProfile(db: D1Database, site: Site, vid: string) {
  const [, v, s, e, p, t] = await db.batch([
    visitorTraitsTable(db),
    db.prepare('SELECT * FROM visitors WHERE site_id = ? AND id = ?').bind(site.id, vid),
    db.prepare('SELECT * FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 100').bind(site.id, vid),
    db
      .prepare('SELECT session_id, ts, type, name, path, props FROM events WHERE site_id = ? AND visitor_id = ? ORDER BY ts DESC LIMIT 1000')
      .bind(site.id, vid),
    db.prepare('SELECT * FROM payments WHERE site_id = ? AND visitor_id = ? ORDER BY ts DESC').bind(site.id, vid),
    db.prepare('SELECT plan, url FROM visitor_traits WHERE site_id = ? AND visitor_id = ?').bind(site.id, vid),
  ]);
  const traits = (t.results[0] ?? {}) as { plan?: string | null; url?: string | null };
  return {
    visitor: v.results[0] ? { ...v.results[0], plan: traits.plan ?? null, user_url: traits.url ?? null } : null,
    sessions: s.results,
    events: e.results,
    payments: p.results,
    currency: site.currency,
    decimals: currencyDecimals(site.currency),
  };
}

export type { FunnelStep };

/** Visitors who completed each step, in order, within the period (optionally split into groups). */
export async function funnel(ctx: Ctx, steps: FunnelStep[], split: FunnelSplit = '') {
  if (!steps.length) return funnelProgress([], steps, split);
  const f = visitSql(ctx);
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const st of steps) {
    if (st.type === 'goal') {
      conds.push(`(e.type = 'goal' AND e.name IN (SELECT value FROM json_each(?)))`);
      params.push(JSON.stringify(goalNames(st.value)));
    } else {
      conds.push(`(e.type = 'pageview' AND e.path GLOB ?)`);
      params.push(st.value);
    }
  }
  const rows = (
    await ctx.db
      .prepare(
        `SELECT e.visitor_id AS v, e.ts, e.type, e.name, e.path, e.props, s.source, s.entry_page,
                s.utm_campaign, s.utm_content, s.utm_term
         FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
         WHERE e.site_id = ? AND e.ts >= ? AND e.ts < ? AND (${conds.join(' OR ')})${f.sql}
         ORDER BY e.ts LIMIT 100000`,
      )
      .bind(ctx.site.id, ctx.range.from, ctx.range.to, ...params, ...f.params)
      .all<FunnelEvent>()
  ).results;
  return funnelProgress(rows, steps, split);
}

/** What led people to one goal: the page, the button, where they came from, what they read first. */
export async function goalReport(ctx: Ctx, name: string) {
  const f = visitSql(ctx);
  const base = `FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
    WHERE e.site_id = ? AND e.type = 'goal' AND e.name = ? AND e.ts >= ? AND e.ts < ?${f.sql}`;
  const params = [ctx.site.id, name, ctx.range.from, ctx.range.to, ...f.params];
  const [g, b] = await ctx.db.batch([
    ctx.db
      .prepare(
        `SELECT e.visitor_id, e.session_id, e.ts, e.path, e.props, s.source, s.referrer_domain, s.entry_page,
                (SELECT COUNT(*) FROM sessions s2 WHERE s2.site_id = s.site_id AND s2.visitor_id = s.visitor_id AND s2.started_at <= s.started_at) AS visit_no
         ${base} ORDER BY e.ts LIMIT 20000`,
      )
      .bind(...params),
    // Pages seen in the same visit up to its first completion (the page it happened on included).
    ctx.db
      .prepare(
        `SELECT DISTINCT pv.visitor_id, pv.path
         FROM (SELECT e.session_id AS sid, MIN(e.ts) AS ts ${base} GROUP BY e.session_id) g
         JOIN events pv ON pv.site_id = ? AND pv.session_id = g.sid AND pv.type = 'pageview' AND pv.ts <= g.ts
         LIMIT 50000`,
      )
      .bind(...params, ctx.site.id),
  ]);
  return summarizeGoal(g.results as unknown as GoalRow[], b.results as unknown as BeforeRow[]);
}
