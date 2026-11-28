import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Area, Bar, CartesianGrid, ComposedChart, Line, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Kpis, Overview } from '../lib/api';
import { AVG_WINDOW, MAX_CHART, METRIC_BY_KEY, TILE_ORDER, fmtMetric, metricValues, type ChartMetric } from '../lib/chartMetrics';
import { useDash } from '../lib/context';
import { bucketLabel, fmtNumber } from '../lib/format';

function Change({ cur, prev, invert = false, partial = false }: { cur: number; prev: number; invert?: boolean; partial?: boolean }) {
  if (partial)
    return (
      <span className="text-xs text-stone-400" title="Tracking started partway through the previous period, so there's no fair comparison yet">
        — no full earlier period
      </span>
    );
  if (!prev) return <span className="text-xs text-stone-400">—</span>;
  const pct = (cur - prev) / prev;
  if (!Number.isFinite(pct)) return null;
  const up = pct >= 0;
  const good = invert ? !up : up;
  return (
    <span className={`inline-flex items-center gap-0.5 text-xs ${good ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500 dark:text-red-400'}`}>
      {Math.abs(Math.round(pct * 100))}% {up ? '↑' : '↓'}
    </span>
  );
}

const Dot = ({ color, off = false, round = false }: { color: string; off?: boolean; round?: boolean }) => (
  <span className={`inline-block h-2.5 w-2.5 shrink-0 ${round ? 'rounded-full' : 'rounded-sm'} ${off ? 'opacity-25' : ''}`} style={{ background: color }} />
);

/**
 * `slice` is the bar (or live box) the tables below are narrowed to; clicking it again clears it.
 * Bars are "<granularity>:<bucket>", live boxes "30m" / "5m".
 * `chart` is the metrics drawn, in the order they were added: the first gets the left axis, the second the right.
 */
export function OverviewCard({
  data,
  slice,
  onSlice,
  chart,
  onChart,
  avg,
  onAvg,
}: {
  data: Overview | null;
  slice?: string;
  onSlice: (slice: string | undefined) => void;
  chart: string[];
  onChart: (keys: string[]) => void;
  avg: boolean;
  onAvg: (avg: boolean) => void;
}) {
  const { money } = useDash();
  const c = data?.current;
  const p = data?.previous;

  const toggle = (key: string) => {
    if (chart.includes(key)) {
      if (chart.length > 1) onChart(chart.filter((k) => k !== key));
    } else if (chart.length < MAX_CHART) onChart([...chart, key]);
  };

  const tiles = TILE_ORDER.map((k) => METRIC_BY_KEY[k]);

  const g = data?.range.granularity ?? 'day';
  const win = AVG_WINDOW[g] ?? AVG_WINDOW.day;
  const pick = (s: string) => onSlice(slice === s ? undefined : s);
  const picked = slice?.startsWith(`${g}:`) ? slice.slice(g.length + 1) : null;

  const liveBoxes = (cls: string) =>
    data &&
    [
      { label: 'Last 30 min', value: data.online30, slice: '30m' },
      { label: 'Last 5 min', value: data.online, slice: '5m' },
    ].map((o) => (
      <button
        key={o.label}
        className={`w-[150px] shrink-0 border-l border-stone-100 px-4 py-3 text-left sm:px-5 sm:py-4 ${cls} ${
          slice === o.slice ? 'bg-visitors/15 shadow-[inset_0_-3px_0_#7cb1ea]' : 'hover:bg-stone-50'
        }`}
        onClick={() => pick(o.slice)}
        title={slice === o.slice ? 'Show the whole period below' : `Show only the ${o.label.toLowerCase()} in the tables below`}
        aria-pressed={slice === o.slice}
      >
        <div className="flex items-center gap-1.5 whitespace-nowrap text-sm text-stone-500">
          <span className="h-2 w-2 animate-pulse rounded-full bg-green-500" /> {o.label}
        </div>
        <div className="mt-1 text-2xl font-semibold sm:text-[28px] leading-tight">{fmtNumber(o.value)}</div>
      </button>
    ));

  const metrics = chart.map((k) => METRIC_BY_KEY[k]);
  const lines = metrics.filter((m) => m.key !== 'revenue');
  const showRevenue = chart.includes('revenue');
  // Chart rows: the raw point plus one value per drawn line (averaged when that's on).
  const rows = useMemo(() => {
    if (!data) return [];
    const vals = Object.fromEntries(lines.map((m) => [m.key, metricValues(data.series, m, avg ? win.n : 1)]));
    return data.series.map((d, i) => ({ ...d, ...Object.fromEntries(lines.map((m) => [`m_${m.key}`, vals[m.key][i]])) }));
  }, [data, chart.join(','), avg, win.n]);

  return (
    <div className="card overflow-hidden">
      {/* Every metric as a tile, in one row you move through with the arrows (or swipe). Click a tile to chart it. */}
      <div className="flex border-b border-stone-100">
        <Scroller dep={c ? 'ready' : 'loading'}>
          {c ? (
            tiles.map((m) => {
              const on = chart.includes(m.key);
              const cur = c[m.key as keyof Kpis];
              return (
                <button
                  key={m.key}
                  className={`w-[160px] shrink-0 snap-start border-r border-stone-100 px-4 py-3 text-left hover:bg-stone-50 sm:w-[184px] sm:px-5 sm:py-4 ${
                    on ? 'shadow-[inset_0_3px_0_var(--tile-color)]' : ''
                  }`}
                  style={{ '--tile-color': m.color } as CSSProperties}
                  onClick={() => toggle(m.key)}
                  title={`${m.hint}. ${on ? 'Click to take it off the chart' : 'Click to put it on the chart'}`}
                  aria-pressed={on}
                >
                  <div className="flex items-center gap-1.5 whitespace-nowrap text-sm text-stone-500">
                    <Dot color={m.color} off={!on} round={m.key !== 'revenue' && m.key !== 'visitors'} />
                    {m.label}
                  </div>
                  <div className="mt-1 text-2xl font-semibold sm:text-[28px] leading-tight tracking-tight">
                    {m.key === 'revenue' ? money(c.revenue, true) : fmtMetric(m, cur, money)}
                  </div>
                  {m.key === 'revenue' && c.adRevenue > 0 && (
                    // Same colors as the bars: subscriptions, reported ads, estimated ads.
                    <div className="flex flex-wrap gap-x-2 text-xs text-stone-500">
                      {[
                        { cls: 'bg-revenue', v: c.paymentRevenue, title: 'Subscriptions' },
                        { cls: 'bg-ads', v: c.adRevenue - c.adEstimated, title: 'Ads (reported)' },
                        { cls: 'bg-adsEst', v: c.adEstimated, title: 'Ads (estimated)' },
                      ]
                        .filter((x) => x.v > 0)
                        .map((x) => (
                          <span key={x.cls} className="inline-flex items-center gap-1" title={x.title}>
                            <span className={`h-2 w-2 rounded-sm ${x.cls}`} />
                            {money(x.v, true)}
                          </span>
                        ))}
                    </div>
                  )}
                  <Change cur={cur} prev={p![m.key as keyof Kpis]} invert={m.invert} partial={data?.previousPartial} />
                </button>
              );
            })
          ) : (
            <div className="h-[98px] w-full animate-pulse bg-stone-50" />
          )}
          {/* Phones: the live boxes ride at the end of the row. Wider screens pin them on the right. */}
          {liveBoxes('sm:hidden')}
        </Scroller>
        <div className="hidden shrink-0 sm:flex">{liveBoxes('')}</div>
      </div>

      {/* What's on the chart: one chip per metric and the rolling-average switch. */}
      <div className="flex flex-wrap items-center gap-2 px-3 pt-4 sm:px-5">
        {metrics.map((m, i) => (
          <span key={m.key} className="flex items-center gap-1.5 rounded-lg border border-stone-200 py-0.5 pl-2 pr-0.5 text-sm">
            <Dot color={m.color} round={m.key !== 'revenue' && m.key !== 'visitors'} />
            <span>{m.label}</span>
            {i < 2 && <span className="text-xs text-stone-400">{i === 0 ? 'left axis' : 'right axis'}</span>}
            {chart.length > 1 && (
              <button className="rounded-md px-1.5 text-stone-400 hover:bg-stone-100 hover:text-ink" onClick={() => toggle(m.key)} aria-label={`Remove ${m.label}`}>
                ✕
              </button>
            )}
          </span>
        ))}
        <span className="hidden text-xs text-stone-400 sm:inline">Click any tile above to put it on the chart</span>
        <button
          className={`ml-auto rounded-lg border px-2.5 py-0.5 text-sm ${avg ? 'border-stone-400 bg-stone-100 text-ink' : 'border-stone-200 text-stone-500 hover:bg-stone-50'}`}
          onClick={() => onAvg(!avg)}
          aria-pressed={avg}
          title={`Smooth the lines into a ${win.label} so the trend is easier to see (bars stay as they are)`}
        >
          {avg ? '✓ ' : ''}
          {win.label}
        </button>
      </div>

      <div className="h-[260px] px-2 pb-3 pt-3 sm:h-[340px] sm:px-4">
        {data && (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={rows}
              margin={{ top: 5, right: 5, left: 0, bottom: 0 }}
              style={{ cursor: 'pointer' }}
              onClick={(e) => {
                const b = e?.activeLabel;
                if (b) pick(`${g}:${b}`);
              }}
            >
              <defs>
                <linearGradient id="vis" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#8dbdf0" stopOpacity={0.35} />
                  <stop offset="100%" stopColor="#8dbdf0" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} stroke="var(--chart-grid)" strokeDasharray="4 4" />
              {picked && <ReferenceArea yAxisId={chart[0]} x1={picked} x2={picked} fill="#7cb1ea" fillOpacity={0.28} strokeOpacity={0} ifOverflow="visible" />}
              <XAxis
                dataKey="bucket"
                tickFormatter={(b) => bucketLabel(b, g)}
                tick={{ fill: '#a8a29e', fontSize: 12 }}
                axisLine={false}
                tickLine={false}
                minTickGap={24}
              />
              {/* One axis per metric so each line fills the chart; only the first two show their numbers. */}
              {metrics.map((m, i) => (
                <YAxis
                  key={m.key}
                  yAxisId={m.key}
                  orientation={i === 1 ? 'right' : 'left'}
                  hide={i > 1}
                  tick={{ fill: chart.length > 1 ? m.color : '#a8a29e', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                  width={i === 1 ? 56 : 48}
                  allowDecimals={m.unit !== 'count'}
                  tickFormatter={(v) => fmtMetric(m, v, money, true)}
                  // Headroom keeps revenue bars in the lower part of the chart, under the lines.
                  domain={m.key === 'revenue' ? [0, (max: number) => Math.max(1, Math.ceil(max * 1.6))] : [0, 'auto']}
                />
              ))}
              <Tooltip
                cursor={{ fill: 'var(--chart-cursor)' }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const d = payload[0].payload as (typeof rows)[0] & Record<string, number | null>;
                  return (
                    <div className="card min-w-[200px] px-4 py-3 text-sm">
                      <div className="mb-2 font-medium">{bucketLabel(d.bucket, g, true)}</div>
                      {metrics.map((m) =>
                        m.key === 'revenue' ? (
                          <div key={m.key}>
                            <Row color={m.color} label="Subscriptions" value={money(d.revenue)} />
                            {d.adActual > 0 && <Row color="#5fb88a" label="Ads" value={money(d.adActual)} />}
                            {d.adEst > 0 && <Row color="#f2c94c" label="Ads (estimated)" value={money(d.adEst)} />}
                            {d.payments > 0 && <Row color="rgb(var(--revenue-soft))" label="Payments" value={String(d.payments)} />}
                          </div>
                        ) : (
                          <Row key={m.key} color={m.color} round={m.key !== 'visitors'} label={m.label} value={fmtMetric(m, d[`m_${m.key}`], money)} />
                        ),
                      )}
                      {avg && lines.length > 0 && <div className="mt-1 text-xs text-stone-400">Lines are a {win.label}</div>}
                      <div className="mt-2 border-t border-stone-100 pt-2 text-xs text-stone-400">
                        {picked === d.bucket ? 'Click to show the whole period below' : 'Click to show only this in the tables below'}
                      </div>
                    </div>
                  );
                }}
              />
              {/* One stack per bucket: subscriptions, then ads the network has reported, then ads still estimated. */}
              {showRevenue &&
                [
                  { key: 'revenue', fill: '#e07b5f' },
                  { key: 'adActual', fill: '#5fb88a' },
                  { key: 'adEst', fill: '#f2c94c' },
                ].map((b) => (
                  <Bar
                    key={b.key}
                    yAxisId="revenue"
                    stackId="revenue"
                    dataKey={b.key}
                    fill={b.fill}
                    radius={[3, 3, 0, 0]}
                    maxBarSize={36}
                    isAnimationActive={false}
                  />
                ))}
              {lines.map((m) => (m.key === 'visitors' ? visitorsArea() : metricLine(m)))}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
}

// Recharts finds its children by type, so these are plain functions returning the element, not components.
function visitorsArea() {
  return (
    <Area
      key="visitors"
      yAxisId="visitors"
      type="monotone"
      dataKey="m_visitors"
      stroke="#7cb1ea"
      strokeWidth={2.5}
      fill="url(#vis)"
      dot={false}
      activeDot={{ r: 4, fill: '#7cb1ea', stroke: 'rgb(var(--surface))', strokeWidth: 2 }}
      isAnimationActive={false}
    />
  );
}
function metricLine(m: ChartMetric) {
  return (
    <Line
      key={m.key}
      yAxisId={m.key}
      type="monotone"
      dataKey={`m_${m.key}`}
      stroke={m.color}
      strokeWidth={2}
      dot={false}
      connectNulls
      activeDot={{ r: 4, fill: m.color, stroke: 'rgb(var(--surface))', strokeWidth: 2 }}
      isAnimationActive={false}
    />
  );
}

/** A row that scrolls sideways, with an arrow on each side that has more to show. */
function Scroller({ children, dep }: { children: ReactNode; dep: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = { left: el.scrollLeft > 4, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 };
    setEdge((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
  }, []);
  useEffect(() => {
    measure();
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure, dep]);
  const go = (dir: number) => {
    const el = ref.current;
    if (el) el.scrollBy({ left: dir * Math.max(160, el.clientWidth - 120), behavior: 'smooth' });
  };
  const arrow = (dir: -1 | 1) => (
    <div
      className={`pointer-events-none absolute inset-y-0 flex items-center from-surface via-surface/90 to-transparent ${
        dir < 0 ? 'left-0 bg-gradient-to-r pl-1.5 pr-8' : 'right-0 bg-gradient-to-l pl-8 pr-1.5'
      }`}
    >
      <button
        className="pointer-events-auto flex h-9 w-9 items-center justify-center rounded-full border border-stone-200 bg-surface text-stone-600 shadow-card hover:bg-stone-50 hover:text-ink"
        onClick={() => go(dir)}
        aria-label={dir < 0 ? 'Previous metrics' : 'More metrics'}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d={dir < 0 ? 'm15 18-6-6 6-6' : 'm9 18 6-6-6-6'} />
        </svg>
      </button>
    </div>
  );
  return (
    <div className="relative min-w-0 flex-1">
      <div ref={ref} onScroll={measure} className="flex snap-x overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {children}
      </div>
      {edge.left && arrow(-1)}
      {edge.right && arrow(1)}
    </div>
  );
}
function Row({ color, label, value, round = false }: { color: string; label: string; value: string; round?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-6 py-0.5">
      <span className="flex items-center gap-2 text-stone-500">
        <Dot color={color} round={round} />
        {label}
      </span>
      <span className="font-medium">{value}</span>
    </div>
  );
}
