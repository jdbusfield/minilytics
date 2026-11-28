import { describe, expect, it } from 'vitest';
import type { SeriesPoint } from '../src/dashboard/lib/api';
import { METRIC_BY_KEY, metricValues, parseChart } from '../src/dashboard/lib/chartMetrics';

const pt = (o: Partial<SeriesPoint>): SeriesPoint => ({
  bucket: '', visitors: 0, pageviews: 0, sessions: 0, bounces: 0, duration: 0, goals: 0, goalVisits: 0, newVisitors: 0,
  allSessions: 0, humanSessions: 0, revenue: 0, payments: 0, customers: 0, adActual: 0, adEst: 0, ...o,
});

describe('chart metrics', () => {
  const series = [pt({ sessions: 10, bounces: 5 }), pt({ sessions: 0 }), pt({ sessions: 90, bounces: 18, visitors: 4 })];

  it('works out a rate per bucket, null with no visits', () => {
    expect(metricValues(series, METRIC_BY_KEY.bounceRate)).toEqual([0.5, null, 0.2]);
  });

  it('averages rates by summing both sides, so busy days weigh more', () => {
    // (5 + 0 + 18) / (10 + 0 + 90)
    expect(metricValues(series, METRIC_BY_KEY.bounceRate, 3)[2]).toBeCloseTo(0.23);
  });

  it('averages counts over the buckets seen so far', () => {
    expect(metricValues(series, METRIC_BY_KEY.visitors, 7)).toEqual([0, 0, 4 / 3]);
  });

  it('bot share ignores the Hide bots switch', () => {
    expect(metricValues([pt({ allSessions: 40, humanSessions: 10 })], METRIC_BY_KEY.botShare)).toEqual([0.75]);
  });

  it('falls back to visitors + revenue and drops unknown keys', () => {
    expect(parseChart(undefined)).toEqual(['visitors', 'revenue']);
    expect(parseChart('bounceRate,nope,bounceRate')).toEqual(['bounceRate']);
  });
});
