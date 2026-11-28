import type { SeriesPoint } from './api';
import { fmtDuration, fmtNumber, fmtPct } from './format';

export type Unit = 'count' | 'pct' | 'time' | 'money' | 'ratio';

export interface ChartMetric {
  key: string;
  label: string;
  group: 'Traffic' | 'Engagement' | 'Money' | 'Quality';
  color: string;
  unit: Unit;
  /** Lower is better (the change arrow turns green when it falls). */
  invert?: boolean;
  /** One line under the name in the picker. */
  hint: string;
  /** value = num / den * scale; no den means a plain count. Kept apart so averages weigh each bucket by its size. */
  num: (d: SeriesPoint) => number;
  den?: (d: SeriesPoint) => number;
  scale?: number;
}

const adTotal = (d: SeriesPoint) => d.revenue + d.adActual + d.adEst;

/** Everything the chart can draw. Keys match the KPI tiles where there is one. */
export const CHART_METRICS: ChartMetric[] = [
  { key: 'visitors', label: 'Visitors', group: 'Traffic', color: '#7cb1ea', unit: 'count', hint: 'Different people', num: (d) => d.visitors },
  { key: 'sessions', label: 'Visits', group: 'Traffic', color: '#4f46e5', unit: 'count', hint: 'A visit ends after 30 minutes idle', num: (d) => d.sessions },
  { key: 'pageviews', label: 'Pageviews', group: 'Traffic', color: '#64748b', unit: 'count', hint: 'Every page opened', num: (d) => d.pageviews },
  { key: 'pagesPerVisit', label: 'Pages per visit', group: 'Traffic', color: '#0891b2', unit: 'ratio', hint: 'How deep people go', num: (d) => d.pageviews, den: (d) => d.sessions },
  { key: 'newVisitors', label: 'New visitors', group: 'Traffic', color: '#65a30d', unit: 'count', hint: 'People here for the first time', num: (d) => d.newVisitors },
  { key: 'newShare', label: 'New visitor share', group: 'Traffic', color: '#a3a21b', unit: 'pct', hint: 'Share of visitors who are new; the rest came back', num: (d) => d.newVisitors, den: (d) => d.visitors },
  { key: 'bounceRate', label: 'Bounce rate', group: 'Engagement', color: '#8b5cf6', unit: 'pct', invert: true, hint: 'Visits with one page and no goal', num: (d) => d.bounces, den: (d) => d.sessions },
  { key: 'avgDuration', label: 'Session time', group: 'Engagement', color: '#14b8a6', unit: 'time', hint: 'Average visit length', num: (d) => d.duration, den: (d) => d.sessions },
  { key: 'goals', label: 'Goal completions', group: 'Engagement', color: '#c026d3', unit: 'count', hint: 'Sign ups, Go Pro clicks and every other goal', num: (d) => d.goals },
  { key: 'goalRate', label: 'Visits with a goal', group: 'Engagement', color: '#e879f9', unit: 'pct', hint: 'Share of visits that completed any goal', num: (d) => d.goalVisits, den: (d) => d.sessions },
  { key: 'revenue', label: 'Revenue', group: 'Money', color: '#e07b5f', unit: 'money', hint: 'Subscriptions + ads, as bars', num: adTotal },
  { key: 'conversionRate', label: 'Conversion rate', group: 'Money', color: '#db2777', unit: 'pct', hint: 'New paying customers per visitor', num: (d) => d.customers, den: (d) => d.visitors },
  { key: 'revenuePerVisitor', label: 'Revenue/visitor', group: 'Money', color: '#b45309', unit: 'money', hint: 'Subscriptions + ads per visitor', num: adTotal, den: (d) => d.visitors },
  { key: 'adRpm', label: 'Ad RPM', group: 'Money', color: '#16a34a', unit: 'money', hint: 'Ad money per 1,000 pageviews', num: (d) => d.adActual + d.adEst, den: (d) => d.pageviews, scale: 1000 },
  { key: 'botShare', label: 'Bot share', group: 'Quality', color: '#dc2626', unit: 'pct', invert: true, hint: 'Visits with no real mouse, touch or key input (ignores Hide bots)', num: (d) => d.allSessions - d.humanSessions, den: (d) => d.allSessions },
];

/** Order of the tiles above the chart: the six that were always there first, then the rest. */
export const TILE_ORDER = [
  'visitors', 'revenue', 'conversionRate', 'revenuePerVisitor', 'bounceRate', 'avgDuration',
  'sessions', 'pageviews', 'pagesPerVisit', 'newVisitors', 'newShare', 'goals', 'goalRate', 'adRpm', 'botShare',
];

export const METRIC_BY_KEY = Object.fromEntries(CHART_METRICS.map((m) => [m.key, m]));
export const DEFAULT_CHART = ['visitors', 'revenue'];
export const MAX_CHART = 5;

export function parseChart(raw: string | undefined): string[] {
  const keys = (raw ?? '').split(',').filter((k) => METRIC_BY_KEY[k]);
  return keys.length ? [...new Set(keys)].slice(0, MAX_CHART) : DEFAULT_CHART;
}

/** Buckets in the rolling average for each granularity. */
export const AVG_WINDOW: Record<string, { n: number; label: string }> = {
  hour: { n: 24, label: '24-hour average' },
  day: { n: 7, label: '7-day average' },
  week: { n: 4, label: '4-week average' },
  month: { n: 3, label: '3-month average' },
};

/**
 * One value per bucket for each metric, or null where it can't be worked out (a rate with no visits).
 * With `window` > 1 each value is a trailing average: summed numerators over summed denominators, so a quiet
 * day doesn't count as much as a busy one.
 */
export function metricValues(series: SeriesPoint[], m: ChartMetric, window = 1): (number | null)[] {
  const scale = m.scale ?? 1;
  return series.map((_, i) => {
    let num = 0;
    let den = 0;
    const from = Math.max(0, i - window + 1);
    for (let j = from; j <= i; j++) {
      num += m.num(series[j]);
      den += m.den ? m.den(series[j]) : 1;
    }
    if (!m.den) return window > 1 ? num / (i - from + 1) : num;
    return den ? (num / den) * scale : null;
  });
}

export function fmtMetric(m: ChartMetric, v: number | null | undefined, money: (minor: number, compact?: boolean) => string, axis = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  switch (m.unit) {
    case 'pct':
      return fmtPct(v, axis || v >= 0.1 ? 0 : 2);
    case 'time':
      return fmtDuration(v);
    case 'money':
      return money(v, axis);
    case 'ratio':
      return v.toFixed(axis ? 1 : 2);
    default:
      return fmtNumber(v);
  }
}
