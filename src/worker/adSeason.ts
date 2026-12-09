/**
 * What a pageview's ads are worth on a given day of the year, relative to early December (1.0), for US display
 * ads. Advertisers' budgets follow the calendar: rates climb through the fall, peak from Black Friday to Cyber
 * Monday, slide after Christmas, drop sharply on January 1 and are lowest in January and February, with a lift
 * in the last week of each quarter (Mar, Jun, Sep). Industry pattern, not fitted to a site: Minilytics doesn't
 * have a year of any site's ad history yet.
 *
 * Ad rates are learned from recent days divided by their day's value here, and an estimate is multiplied by its
 * own day's value, so a rate learned in the Black Friday rush isn't carried into January. Over FanRanked's Nov 9 -
 * Dec 8 2026 days this cut the typical daily miss from 13.4% to 12.3% and the weekly one from 8.6% to 5.5%.
 */

/** Middle of each month, January first. */
const MONTH = [0.62, 0.68, 0.78, 0.8, 0.85, 0.9, 0.8, 0.85, 0.9, 0.92, 0.92, 1.0];

const utc = (y: number, m: number, d: number) => Date.UTC(y, m, d);

/** The calendar's value for a YYYY-MM-DD day. */
export function adSeason(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return 1;
  // US Thanksgiving is the fourth Thursday of November.
  const thanksgiving = 22 + ((4 - new Date(utc(y, 10, 1)).getUTCDay() + 7) % 7);
  if (m === 11 && d > thanksgiving && d <= thanksgiving + 4) return 1.3; // Black Friday to Cyber Monday
  if (m === 11 && d === thanksgiving) return 1.05;
  if (m === 11 && d >= thanksgiving - 6 && d < thanksgiving) return 1.0;
  if (m === 12 && d >= 21 && d <= 24) return 0.92;
  if (m === 12 && d >= 25) return 0.75;
  if (m === 12 && d >= 15) return 1.0;
  if (m === 1 && d <= 7) return 0.58;
  const t = utc(y, m - 1, d);
  // Climbing back out of the January low.
  if (m === 1 || (m === 2 && d < 15)) return 0.58 + ((0.68 - 0.58) * (t - utc(y, 0, 8))) / (utc(y, 1, 15) - utc(y, 0, 8));
  // Between the middles of two months.
  const mid = utc(y, m - 1, 15);
  const [a, b] = t < mid ? [utc(y, m - 2, 15), mid] : [mid, utc(y, m, 15)];
  const va = MONTH[(new Date(a).getUTCMonth() + 12) % 12];
  const vb = MONTH[new Date(b).getUTCMonth()];
  const lastDay = new Date(utc(y, m, 0)).getUTCDate();
  const quarterEnd = (m === 3 || m === 6 || m === 9) && d > lastDay - 7 ? 1.08 : 1;
  return quarterEnd * (va + ((vb - va) * (t - a)) / (b - a));
}
