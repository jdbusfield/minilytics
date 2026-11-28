export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: init?.json !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const data: any = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth')) {
    window.dispatchEvent(new Event('ml:logout'));
  }
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
}

export interface Site {
  id: string;
  name: string;
  domain: string;
  timezone: string;
  currency: string;
  api_key: string;
  dodo_webhook_secret: string | null;
  created_at: number;
  visitors24h?: number;
  online?: number;
}

export interface Kpis {
  visitors: number;
  sessions: number;
  pageviews: number;
  bounceRate: number;
  avgDuration: number;
  /** Payments plus ad revenue. */
  revenue: number;
  paymentRevenue: number;
  adRevenue: number;
  /** The part of adRevenue the ad network hasn't reported yet. */
  adEstimated: number;
  payments: number;
  customers: number;
  conversionRate: number;
  revenuePerVisitor: number;
  pagesPerVisit: number;
  newVisitors: number;
  newShare: number;
  goals: number;
  goalRate: number;
  /** Ad money per 1,000 pageviews. */
  adRpm: number;
  /** Share of visits with no real input, whatever the Hide bots switch says. */
  botShare: number;
}

export interface Overview {
  range: { from: number; to: number; granularity: 'hour' | 'day' | 'week' | 'month' };
  currency: string;
  decimals: number;
  current: Kpis;
  previous: Kpis;
  /** Visitors active in the last 5 minutes. */
  online: number;
  /** Visitors active in the last 30 minutes (what GA's realtime report shows). */
  online30: number;
  /** The comparison period starts before tracking did, so % changes would mislead. */
  previousPartial?: boolean;
  /** `revenue` is payments only here; ads are `adActual` (reported) and `adEst` (estimated). */
  series: SeriesPoint[];
}

/** Raw counts per chart bucket; the chart works out rates from them. */
export interface SeriesPoint {
  bucket: string;
  visitors: number;
  pageviews: number;
  /** Visits. */
  sessions: number;
  /** Visits with one page and no goal. */
  bounces: number;
  /** Total visit time in ms. */
  duration: number;
  goals: number;
  /** Visits that completed at least one goal. */
  goalVisits: number;
  /** Visitors on their first visit. */
  newVisitors: number;
  /** Visits counted with the Hide bots switch ignored, and how many of them were human. */
  allSessions: number;
  humanSessions: number;
  revenue: number;
  payments: number;
  /** New (non-renewal) paying customers. */
  customers: number;
  adActual: number;
  adEst: number;
}

export interface BreakdownRow {
  label: string | null;
  visitors: number;
  pageviews?: number;
  revenue: number;
  customers: number;
  extra?: string | null;
}

export type Filters = Record<string, string>;

export interface Query {
  period: string;
  from?: string;
  to?: string;
  granularity?: string;
  filters: Filters;
  /** Include visits that never had real mouse, touch or key input (crawlers). Off by default. */
  everyone?: boolean;
  /** A clicked chart bar ("hour:2026-11-13T14:00") or live box ("30m", "5m"): narrows the tables, not the chart. */
  slice?: string;
  /** Metrics drawn on the chart, comma separated (chart-only: never sent to the API). */
  chart?: string;
  /** Draw the chart's lines as a rolling average (chart-only). */
  avg?: boolean;
}

export function qs(q: Query, extra: Record<string, string | number> = {}) {
  const p = new URLSearchParams();
  p.set('period', q.period);
  if (q.from) p.set('from', q.from);
  if (q.to) p.set('to', q.to);
  if (q.granularity) p.set('granularity', q.granularity);
  if (Object.keys(q.filters).length) p.set('filters', JSON.stringify(q.filters));
  if (!q.everyone) p.set('humans', '1');
  if (q.slice) p.set('slice', q.slice);
  for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
  return p.toString();
}
