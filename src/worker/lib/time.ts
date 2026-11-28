const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Offset of `tz` from UTC in ms at `at` (positive east of UTC). */
export function tzOffset(tz: string, at: number = Date.now()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(at));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return Math.round((asUTC - Math.floor(at / 1000) * 1000) / 60_000) * 60_000;
  } catch {
    return 0;
  }
}

/** Midnight (site time) of the day containing `at`, as a UTC timestamp. */
export function startOfDay(at: number, tz: string): number {
  const off = tzOffset(tz, at);
  return Math.floor((at + off) / DAY) * DAY - off;
}

/** Parse YYYY-MM-DD as midnight in the site's timezone. */
function parseDay(s: string, tz: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return utc - tzOffset(tz, utc);
}

export type Granularity = 'hour' | 'day' | 'week' | 'month';

export interface Range {
  from: number;
  to: number;
  granularity: Granularity;
}

export const PERIODS = ['today', 'yesterday', '24h', '48h', '7d', '30d', '90d', '12m', 'all', 'custom'] as const;
export type Period = (typeof PERIODS)[number];

export function resolveRange(
  q: { period?: string; from?: string; to?: string; granularity?: string },
  tz: string,
  siteCreatedAt: number,
  now = Date.now(),
): Range {
  const today = startOfDay(now, tz);
  let from: number;
  let to = now;
  switch (q.period as Period) {
    case 'today':
      from = today;
      break;
    case 'yesterday':
      from = startOfDay(today - 1, tz);
      to = today;
      break;
    case '24h':
      from = now - 24 * HOUR;
      break;
    case '48h':
      from = now - 48 * HOUR;
      break;
    case '7d':
      from = startOfDay(today - 6 * DAY + HOUR, tz);
      break;
    case '90d':
      from = startOfDay(today - 89 * DAY + HOUR, tz);
      break;
    case '12m':
      from = startOfDay(today - 364 * DAY + HOUR, tz);
      break;
    case 'all':
      from = startOfDay(siteCreatedAt, tz);
      break;
    case 'custom': {
      const f = q.from ? parseDay(q.from, tz) : null;
      const t = q.to ? parseDay(q.to, tz) : null;
      from = f ?? today;
      // `to` is inclusive of the whole day.
      to = Math.min(t !== null ? startOfDay(t + DAY + HOUR, tz) : now, now);
      if (to <= from) to = from + DAY;
      break;
    }
    case '30d':
    default:
      from = startOfDay(today - 29 * DAY + HOUR, tz);
  }
  const span = to - from;
  const auto: Granularity = span <= 2 * DAY + HOUR ? 'hour' : span <= 120 * DAY ? 'day' : span <= 400 * DAY ? 'week' : 'month';
  const g = (['hour', 'day', 'week', 'month'] as const).includes(q.granularity as Granularity)
    ? (q.granularity as Granularity)
    : auto;
  // Hourly buckets over months would be thousands of points; fall back to the automatic choice.
  const granularity = g === 'hour' && span > 7 * DAY ? auto : g;
  return { from, to, granularity };
}

/**
 * The site's UTC offset across a range: one number, or pieces split at each clock change
 * (each piece runs up to `until`, exclusive). A single offset for a range that crosses a clock
 * change files the hour around midnight under the wrong day, so a period that starts before
 * the change grows a stray almost-empty first day.
 */
export type Offset = number | { until: number; off: number }[];

export function offsetSegments(tz: string, from: number, to: number): Offset {
  const segs: { until: number; off: number }[] = [];
  let cur = tzOffset(tz, from);
  let prev = from;
  for (let t = from + DAY; ; t += DAY) {
    const at = Math.min(t, to);
    const o = tzOffset(tz, at);
    if (o !== cur) {
      // The change is somewhere in (prev, at]: find the first whole minute on the new offset.
      let lo = Math.floor(prev / 60_000);
      let hi = Math.ceil(at / 60_000);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (tzOffset(tz, mid * 60_000) === cur) lo = mid;
        else hi = mid;
      }
      segs.push({ until: hi * 60_000, off: cur });
      cur = o;
    }
    prev = at;
    if (at >= to) break;
  }
  if (!segs.length) return cur;
  segs.push({ until: Number.MAX_SAFE_INTEGER, off: cur });
  return segs;
}

export function offsetAt(o: Offset, at: number): number {
  return typeof o === 'number' ? o : o.find((s) => at < s.until)!.off;
}

function offsetExpr(col: string, o: Offset): string {
  if (typeof o === 'number') return String(Math.trunc(o));
  const last = o[o.length - 1];
  return `(CASE ${o
    .slice(0, -1)
    .map((s) => `WHEN ${col} < ${s.until} THEN ${Math.trunc(s.off)}`)
    .join(' ')} ELSE ${Math.trunc(last.off)} END)`;
}

/** SQLite expression that turns a ms timestamp column into a bucket label in site time. */
export function bucketSql(col: string, g: Granularity, offset: Offset): string {
  const t = `((${col} + ${offsetExpr(col, offset)}) / 1000)`;
  switch (g) {
    case 'hour':
      return `strftime('%Y-%m-%dT%H:00', ${t}, 'unixepoch')`;
    case 'day':
      return `strftime('%Y-%m-%d', ${t}, 'unixepoch')`;
    case 'week':
      return `date(${t}, 'unixepoch', 'weekday 0', '-6 days')`;
    case 'month':
      return `strftime('%Y-%m', ${t}, 'unixepoch')`;
  }
}

/** Every bucket label in the range, so the chart has no gaps. Mirrors bucketSql. */
export function bucketLabels(range: Range, offset: Offset): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  // Hour steps whatever the granularity: a 24-hour step drifts off local midnight after a clock change
  // and can skip the last day.
  for (let t = range.from; t < range.to; t += HOUR) {
    const d = new Date(t + offsetAt(offset, t));
    let label: string;
    const iso = d.toISOString();
    if (range.granularity === 'hour') label = iso.slice(0, 13) + ':00';
    else if (range.granularity === 'day') label = iso.slice(0, 10);
    else if (range.granularity === 'month') label = iso.slice(0, 7);
    else {
      // Monday of this week (matches SQLite 'weekday 0', '-6 days', i.e. next Sunday minus 6).
      const dow = d.getUTCDay();
      const daysToSunday = (7 - dow) % 7;
      label = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysToSunday - 6)).toISOString().slice(0, 10);
    }
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

/**
 * A narrower window inside the period, picked on the dashboard: one chart bar ("hour:2026-11-13T14:00",
 * "day:2026-11-13", "week:2026-11-09", "month:2026-11", all in site time) or the live boxes ("30m", "5m").
 * The tables below the chart use it; the chart itself keeps the whole period.
 * `active` means "visits seen in the window" (like the live boxes) rather than "visits that started in it"
 * (like the chart bars).
 */
export interface Slice {
  from: number;
  to: number;
  active: boolean;
}

export function resolveSlice(slice: string | undefined, range: Range, tz: string, now = Date.now()): Slice | null {
  if (!slice) return null;
  const live = /^(\d{1,3})m$/.exec(slice);
  if (live) {
    const mins = Math.min(Number(live[1]), 24 * 60);
    return mins > 0 ? { from: now - mins * 60_000, to: now, active: true } : null;
  }
  const m = /^(hour|day|week|month):(\d{4})-(\d{2})(?:-(\d{2}))?(?:T(\d{2}):00)?$/.exec(slice);
  if (!m) return null;
  const [, g, y, mo, d, h] = m;
  // Local wall-clock start and end of the bucket, then shifted to UTC with the offset at that moment.
  let start: number;
  let end: number;
  if (g === 'hour') {
    if (!d || !h) return null;
    start = Date.UTC(+y, +mo - 1, +d, +h);
    end = start + HOUR;
  } else if (g === 'month') {
    if (d) return null;
    start = Date.UTC(+y, +mo - 1, 1);
    end = Date.UTC(+y, +mo, 1);
  } else {
    if (!d || h) return null;
    start = Date.UTC(+y, +mo - 1, +d);
    end = start + (g === 'week' ? 7 : 1) * DAY;
  }
  const from = Math.max(range.from, start - tzOffset(tz, start));
  const to = Math.min(range.to, end - tzOffset(tz, end));
  return to > from ? { from, to, active: false } : null;
}
