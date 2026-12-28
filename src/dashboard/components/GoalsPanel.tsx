import { useState } from 'react';
import { api, qs, type BreakdownRow } from '../lib/api';
import { useDash } from '../lib/context';
import { countryName, fmtAgo, fmtDateTime, fmtDuration, fmtNumber, fmtPct, shortId } from '../lib/format';
import { useApi } from '../lib/useApi';
import { GoalReport, propLabel } from './GoalReport';
import { Avatar, BrowserIcon, DeviceIcon, Flag, OSIcon, SourceIcon } from './Icons';
import { Modal } from './Modal';
import { PlanBadge } from './PlanBadge';

type Tab = 'goal' | 'funnel' | 'user' | 'journey';

export function GoalsPanel({ totalVisitors }: { totalVisitors: number }) {
  const [tab, setTab] = useState<Tab>('journey');
  const [search, setSearch] = useState('');
  return (
    <div className="card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <div className="tabs">
          {(['goal', 'funnel', 'user', 'journey'] as const).map((t) => (
            <button key={t} className={`tab capitalize ${tab === t ? 'tab-active' : ''}`} onClick={() => setTab(t)}>
              {t === 'journey' ? 'Journey' : t === 'user' ? 'Users' : t === 'goal' ? 'Goals' : 'Funnel'}
            </button>
          ))}
        </div>
        {(tab === 'user' || tab === 'journey') && (
          <input className="input max-w-[240px] py-1.5" placeholder="🔍 Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        )}
      </div>
      {tab === 'goal' && <Goals totalVisitors={totalVisitors} />}
      {tab === 'funnel' && <Funnels />}
      {tab === 'user' && <Users search={search} />}
      {tab === 'journey' && <Journey search={search} />}
    </div>
  );
}

function Goals({ totalVisitors }: { totalVisitors: number }) {
  const { site, q, reloadKey, money, addFilter } = useDash();
  const { data } = useApi<BreakdownRow[]>(`/api/sites/${site.id}/breakdown?${qs(q, { dim: 'goal' })}`, reloadKey);
  const [open, setOpen] = useState<string | null>(null);
  if (!data) return <div className="h-40 animate-pulse" />;
  if (!data.length)
    return (
      <div className="p-8 text-center text-sm text-stone-500">
        No goals yet. Add <code className="rounded bg-stone-100 px-1">data-ml-goal="signup_click"</code> to any button, or call{' '}
        <code className="rounded bg-stone-100 px-1">window.minilytics('goal', 'signup')</code>.
      </div>
    );
  return (
    <>
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-stone-500">
          <th className="px-3 pb-2 font-medium">Goal</th>
          <th className="pb-2 text-right font-medium">Visitors</th>
          <th className="hidden pb-2 text-right font-medium sm:table-cell">Completions</th>
          <th className="pb-2 pl-2 text-right font-medium sm:pl-0">
            <span className="sm:hidden">Conv.</span>
            <span className="hidden sm:inline">Conversion</span>
          </th>
          <th className="px-3 pb-2 text-right font-medium">Revenue</th>
        </tr>
      </thead>
      <tbody>
        {data.map((g) => (
          <tr key={g.label} className="cursor-pointer border-t border-stone-100 hover:bg-stone-50" onClick={() => setOpen(g.label ?? '')} title="See what led people to this goal">
            <td className="px-3 py-2.5 font-medium [overflow-wrap:anywhere]">
              🎯 {g.label} <span className="ml-1 text-xs font-normal text-stone-400">What led here ›</span>
            </td>
            <td className="py-2.5 text-right">{fmtNumber(g.visitors)}</td>
            <td className="hidden py-2.5 text-right sm:table-cell">{fmtNumber(g.pageviews ?? 0)}</td>
            <td className="py-2.5 pl-2 text-right sm:pl-0">{totalVisitors ? fmtPct(g.visitors / totalVisitors, 1) : '—'}</td>
            <td className="px-3 py-2.5 text-right">{money(g.revenue)}</td>
          </tr>
        ))}
      </tbody>
    </table>
    <Modal open={open !== null} onClose={() => setOpen(null)} title={<>🎯 {open}</>} width="max-w-4xl">
      {open !== null && (
        <GoalReport
          key={open}
          name={open}
          totalVisitors={totalVisitors}
          onFilter={() => {
            addFilter('goal', open);
            setOpen(null);
          }}
        />
      )}
    </Modal>
    </>
  );
}

interface FunnelDef {
  id: string;
  name: string;
  steps: { type: 'page' | 'goal'; value: string }[];
}

function Funnels() {
  const { site, q, reloadKey } = useDash();
  const [version, setVersion] = useState(0);
  const { data: funnels } = useApi<FunnelDef[]>(`/api/sites/${site.id}/funnels`, version);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const current = funnels?.find((f) => f.id === selected) ?? funnels?.[0];
  const [split, setSplit] = useState('');
  const { data: result } = useApi<FunnelResult>(
    current ? `/api/sites/${site.id}/funnels/${current.id}/stats?${qs(q, { split })}` : null,
    reloadKey + version,
  );
  const stats = result?.steps;

  if (!funnels) return <div className="h-40 animate-pulse" />;
  if (creating || !funnels.length)
    return (
      <FunnelForm
        onDone={(id) => {
          setCreating(false);
          if (id) setSelected(id);
          setVersion((v) => v + 1);
        }}
        canCancel={funnels.length > 0}
      />
    );

  const top = stats?.[0]?.visitors || 0;
  return (
    <div className="px-3 pb-3">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <select
          className="input w-auto py-1.5"
          value={current?.id}
          onChange={(e) => {
            setSelected(e.target.value);
            setSplit('');
          }}
        >
          {funnels.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        <select className="input w-auto py-1.5" value={split} onChange={(e) => setSplit(e.target.value)} title="Compare groups of visitors through this funnel">
          <option value="">No split</option>
          {Object.entries(VISIT_SPLIT_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              Split by {label.toLowerCase()}
            </option>
          ))}
          {(result?.splitKeys ?? []).map((k) => (
            <option key={k} value={`prop:${k}`}>
              Split by {propLabel(k).toLowerCase()}
            </option>
          ))}
        </select>
        <button className="btn py-1.5" onClick={() => setCreating(true)}>
          + New funnel
        </button>
        {current && (
          <button
            className="btn py-1.5 text-red-600 dark:text-red-400"
            onClick={async () => {
              if (!confirm(`Delete funnel "${current.name}"?`)) return;
              await api(`/api/sites/${site.id}/funnels/${current.id}`, { method: 'DELETE' });
              setSelected(null);
              setVersion((v) => v + 1);
            }}
          >
            Delete
          </button>
        )}
      </div>
      <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${Math.max(1, stats?.length ?? 1)}, minmax(0, 1fr))` }}>
        {stats?.map((s, i) => {
          const pct = top ? s.visitors / top : 0;
          const prev = i ? stats[i - 1].visitors : s.visitors;
          return (
            <div key={i} className="min-w-0">
              <div className="flex h-48 items-end rounded-xl bg-stone-50">
                <div className="w-full rounded-xl bg-visitors/70 transition-all" style={{ height: `${Math.max(pct * 100, 2)}%` }} />
              </div>
              <div className="mt-2 truncate text-sm font-medium" title={s.value}>
                {i + 1}. {s.type === 'goal' ? '🎯 ' : ''}
                {stepName(s)}
              </div>
              <div className="text-sm text-stone-600">
                {fmtNumber(s.visitors)} visitors · {fmtPct(pct, pct < 0.1 ? 1 : 0)}
              </div>
              {i > 0 && (
                <div className="text-xs text-stone-500">
                  {prev ? fmtPct(s.visitors / prev) : '0%'} of step {i} · <span className="text-red-500 dark:text-red-400">−{prev ? fmtPct(1 - s.visitors / prev) : '0%'}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {split && result && <FunnelGroups result={result} split={split} />}
    </div>
  );
}

const VISIT_SPLIT_LABELS: Record<string, string> = {
  source: 'Source',
  entry_page: 'Landing page',
  utm_campaign: 'Campaign',
  utm_content: 'Ad',
  utm_term: 'Keyword',
};

interface FunnelResult {
  steps: (FunnelDef['steps'][0] & { visitors: number })[];
  groups: { label: string; counts: number[] }[];
  splitKeys: string[];
}

const stepName = (s: FunnelDef['steps'][0]) => (s.type === 'page' && s.value === '/*' ? 'Any page' : s.value.replace(/\s*,\s*/g, ' or '));

/** The funnel again, one row per group, so you can see which sources or buttons carry people through. */
function FunnelGroups({ result, split }: { result: FunnelResult; split: string }) {
  const { steps, groups } = result;
  // Split by a goal's detail, the rows only start at that goal: people before it have no group yet.
  const startAt = split.startsWith('prop:') ? Math.max(0, steps.findIndex((s) => s.type === 'goal')) : 0;
  const head = VISIT_SPLIT_LABELS[split] ?? propLabel(split.slice(5));
  if (!groups.length) return <p className="mt-6 text-center text-sm text-stone-400">Nobody to split in this period.</p>;
  return (
    <div className="mt-6 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-stone-500">
            <th className="pb-2 pr-3 font-medium">{head}</th>
            {steps.slice(startAt).map((s, i) => (
              <th key={i} className="pb-2 pl-3 text-right font-medium" title={s.value}>
                <span className="block max-w-[140px] truncate sm:ml-auto">
                  {startAt + i + 1}. {stepName(s)}
                </span>
              </th>
            ))}
            <th className="pb-2 pl-3 text-right font-medium">Converted</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => {
            const first = g.counts[startAt];
            const last = g.counts.at(-1)!;
            return (
              <tr key={g.label} className="border-t border-stone-100">
                <td className="max-w-[260px] truncate py-2 pr-3 font-medium" title={g.label}>
                  {g.label}
                </td>
                {g.counts.slice(startAt).map((c, i) => (
                  <td key={i} className={`py-2 pl-3 text-right ${c ? '' : 'text-stone-300'}`}>
                    {fmtNumber(c)}
                  </td>
                ))}
                <td className={`py-2 pl-3 text-right font-medium ${last ? 'text-revenue' : 'text-stone-400'}`}>{first ? fmtPct(last / first, 1) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function FunnelForm({ onDone, canCancel }: { onDone: (id?: string) => void; canCancel: boolean }) {
  const { site } = useDash();
  const [name, setName] = useState('Signup funnel');
  const [steps, setSteps] = useState<FunnelDef['steps']>([
    { type: 'page', value: '/' },
    { type: 'page', value: '/pricing' },
    { type: 'goal', value: 'checkout' },
  ]);
  const [error, setError] = useState('');
  const set = (i: number, patch: Partial<FunnelDef['steps'][0]>) => setSteps((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <form
      className="max-w-xl space-y-3 px-3 pb-3"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          const f = await api<FunnelDef>(`/api/sites/${site.id}/funnels`, { method: 'POST', json: { name, steps } });
          onDone(f.id);
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <p className="text-sm text-stone-500">
        Steps are counted in order per visitor. Page paths support wildcards like <code>/blog/*</code> (<code>/*</code> is any page). A goal step can
        accept either of several goals: <code>purchase, trial_start</code>.
      </p>
      <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Funnel name" />
      {steps.map((s, i) => (
        <div key={i} className="flex gap-2">
          <select className="input w-28" value={s.type} onChange={(e) => set(i, { type: e.target.value as 'page' | 'goal' })}>
            <option value="page">Page</option>
            <option value="goal">Goal</option>
          </select>
          <input className="input" value={s.value} onChange={(e) => set(i, { value: e.target.value })} placeholder={s.type === 'page' ? '/pricing' : 'signup'} />
          <button type="button" className="btn px-3" onClick={() => setSteps((x) => x.filter((_, j) => j !== i))} disabled={steps.length <= 2}>
            ✕
          </button>
        </div>
      ))}
      <div className="flex gap-2">
        <button type="button" className="btn" onClick={() => setSteps((s) => [...s, { type: 'page', value: '' }])} disabled={steps.length >= 10}>
          + Step
        </button>
        <button className="btn-dark">Save funnel</button>
        {canCancel && (
          <button type="button" className="btn" onClick={() => onDone()}>
            Cancel
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </form>
  );
}

function VisitorCell({ id, name, email, country, city, device, os, browser, badge }: Record<string, any>) {
  return (
    <div className="flex items-center gap-2.5 sm:gap-3">
      {/* Phones: smaller avatar, name may wrap, and device/OS/browser live in the visitor modal. */}
      <span className="shrink-0 sm:hidden">
        <Avatar id={id} size={32} />
      </span>
      <span className="hidden shrink-0 sm:block">
        <Avatar id={id} size={44} />
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 sm:flex-nowrap">
          <span className="font-medium [overflow-wrap:anywhere] sm:truncate">{name || email || `Visitor ${shortId(id)}`}</span>
          {badge}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-stone-500">
          <span className="flex items-center gap-1">
            <Flag cc={country} size={15} /> {city ? `${city}, ` : ''}
            {countryName(country)}
          </span>
          <span className="hidden items-center gap-1 sm:flex">
            <DeviceIcon name={device} size={15} /> {device}
          </span>
          <span className="hidden items-center gap-1 sm:flex">
            <OSIcon name={os} size={15} /> {os}
          </span>
          <span className="hidden items-center gap-1 sm:flex">
            <BrowserIcon name={browser} size={15} /> {browser}
          </span>
        </div>
      </div>
    </div>
  );
}

/** A payment with no visitor: no avatar or device details to show, just who paid if the provider said. */
function UnlinkedPaymentCell({ name, email, renewal, badge }: Record<string, any>) {
  return (
    <div className="flex items-center gap-2.5 sm:gap-3">
      <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-stone-100 text-base text-stone-400 ring-2 ring-surface sm:h-11 sm:w-11 sm:text-xl">
        $
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 sm:flex-nowrap">
          <span className="font-medium [overflow-wrap:anywhere] sm:truncate">{name || email || (renewal ? 'Earlier subscriber' : 'Unknown buyer')}</span>
          {badge}
        </div>
        <div className="mt-0.5 text-sm text-stone-500">{renewal ? 'Renewal from before tracking started' : 'Not linked to a visit'}</div>
      </div>
    </div>
  );
}

function matches(r: Record<string, any>, search: string) {
  if (!search) return true;
  const s = search.toLowerCase();
  return ['name', 'email', 'pay_email', 'pay_name', 'user_id', 'plan', 'source', 'country', 'city', 'visitor_id', 'utm_campaign', 'ref'].some((k) =>
    String(r[k] ?? '').toLowerCase().includes(s),
  );
}

function ShowAll({ total, shown, onClick }: { total: number; shown: number; onClick: () => void }) {
  if (total <= shown) return null;
  return (
    <button className="mx-auto mt-3 block text-xs font-semibold uppercase tracking-wider text-stone-500 hover:text-ink" onClick={onClick}>
      Show all {total}
    </button>
  );
}

function CustomerBadge({ renewal }: { renewal: number }) {
  return (
    <span className="rounded-md border border-revenue/30 bg-revenueSoft/50 px-1.5 py-0.5 text-xs text-revenue">{renewal ? 'Returning' : 'Customer'}</span>
  );
}

const MATCH_LABELS: Record<string, string> = {
  return_page: 'return page',
  customer: 'earlier payment',
  email: 'email',
  timing: 'checkout click timing',
};

function Journey({ search }: { search: string }) {
  const { site, q, reloadKey, money, openVisitor } = useDash();
  const [all, setAll] = useState(false);
  const [version, setVersion] = useState(0);
  const [rematch, setRematch] = useState<string | null>(null);
  const [reasons, setReasons] = useState<{ id: string; name: string | null; matched: boolean; reason: string | null }[]>([]);
  const { data } = useApi<any[]>(`/api/sites/${site.id}/customers?${qs(q)}`, reloadKey + version);
  if (!data) return <div className="h-40 animate-pulse" />;
  if (!data.length)
    return <div className="p-8 text-center text-sm text-stone-500">No payments in this period. Connect Dodo Payments in site settings to see who paid and where they came from.</div>;
  // Unlinked renewals only link once their first payment does, so they don't count as waiting to be matched.
  const unmatched = data.filter((r) => !r.visitor_id && !r.renewal).length;
  return (
    <div className="overflow-x-auto">
      {unmatched > 0 && (
        <div className="mx-3 mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <span>
            {unmatched} payment{unmatched > 1 ? 's' : ''} not linked to a visitor yet.{' '}
            <a className="underline" href={`/site/${site.id}/settings`}>
              Why?
            </a>
          </span>
          <button
            className="btn py-1.5"
            disabled={rematch === 'working'}
            onClick={async () => {
              setRematch('working');
              const r = await api<{ matched: number; checked: number; details: typeof reasons }>(`/api/sites/${site.id}/rematch`, {
                method: 'POST',
              });
              setRematch(`Matched ${r.matched} of ${r.checked}`);
              setReasons(r.details ?? []);
              setVersion((v) => v + 1);
            }}
          >
            {rematch === 'working' ? 'Matching…' : rematch ?? 'Try matching again'}
          </button>
          {reasons.length > 0 && (
            <ul className="w-full space-y-1 border-t border-amber-200 pt-2 text-xs">
              {reasons.map((r) => (
                <li key={r.id}>
                  <b>{r.name ?? r.id}</b>: {r.matched ? '✓ matched' : '✗ not matched'}
                  {r.reason ? ` · ${r.reason}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {/* Phones show Visitor, Source and Spent; tapping a row opens the full journey. */}
      <table className="w-full text-[15px] sm:min-w-[760px]">
        <thead>
          <tr className="text-left text-sm text-stone-500">
            <th className="px-3 pb-3 font-medium">Visitor</th>
            <th className="pb-3 font-medium">Source</th>
            <th className="pb-3 pl-2 pr-3 font-medium sm:pl-0 sm:pr-0">Spent</th>
            <th className="hidden pb-3 font-medium sm:table-cell">Time to complete</th>
            <th className="hidden pb-3 font-medium sm:table-cell">Completed at</th>
          </tr>
        </thead>
        <tbody>
          {data
            .filter((r) => matches(r, search))
            .slice(0, all || search ? undefined : 10)
            .map((r) => (
              <tr
                key={r.id}
                className={`border-t border-stone-100 ${r.visitor_id ? 'cursor-pointer hover:bg-stone-50' : ''}`}
                onClick={() => r.visitor_id && openVisitor(r.visitor_id)}
              >
                <td className="px-3 py-4">
                  {r.visitor_id ? (
                    <VisitorCell
                      id={r.visitor_id}
                      name={r.name ?? r.pay_name}
                      email={r.email ?? r.pay_email}
                      country={r.country}
                      city={null}
                      device={r.device}
                      os={r.os}
                      browser={r.browser}
                      badge={<CustomerBadge renewal={r.renewal} />}
                    />
                  ) : (
                    <UnlinkedPaymentCell name={r.pay_name} email={r.pay_email} renewal={r.renewal} badge={<CustomerBadge renewal={r.renewal} />} />
                  )}
                </td>
                <td className="py-4">
                  {r.session_id ? (
                    <div className="flex items-center gap-2">
                      <SourceIcon source={r.source} domain={r.referrer_domain} />
                      <div>
                        <div>{r.source}</div>
                        {(r.utm_campaign || r.ref) && <div className="text-xs text-stone-500">{r.utm_campaign || r.ref}</div>}
                        {r.matched_by && r.matched_by !== 'metadata' && (
                          <div className="text-xs text-stone-400" title="How this payment was linked to the visitor">
                            matched by {MATCH_LABELS[r.matched_by] ?? r.matched_by}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : r.renewal ? (
                    <span className="text-stone-400" title="The subscription's first payment isn't linked to a visit, usually because it started before tracking was installed">
                      Before tracking
                    </span>
                  ) : (
                    <span className="text-stone-400" title="No visitor id in the payment metadata, and no return-page, email or timing match">
                      Not attributed
                    </span>
                  )}
                </td>
                <td className="py-4 pl-2 pr-3 font-medium sm:pl-0 sm:pr-0">{money(r.amount)}</td>
                <td className="hidden py-4 sm:table-cell">
                  {r.first_seen ? fmtAgo(r.ts - r.first_seen) : '—'}
                  {r.visits > 0 && <div className="text-xs text-stone-500">{r.visits} visit{r.visits > 1 ? 's' : ''}</div>}
                </td>
                <td className="hidden py-4 sm:table-cell">{fmtDateTime(r.ts, site.timezone)}</td>
              </tr>
            ))}
        </tbody>
      </table>
      {!search && <ShowAll total={data.length} shown={all ? data.length : 10} onClick={() => setAll(true)} />}
    </div>
  );
}

type UserSort = 'recent' | 'visits' | 'pages' | 'time' | 'spent';
const USER_SORTS: { id: UserSort; label: string }[] = [
  { id: 'recent', label: 'Last seen' },
  { id: 'visits', label: 'Most visits' },
  { id: 'pages', label: 'Most pages' },
  { id: 'time', label: 'Most time' },
  { id: 'spent', label: 'Most spent' },
];

type TopPage = { path: string; views: number };

function SortTh({ id, sort, setSort, className, children }: { id: UserSort; sort: UserSort; setSort: (s: UserSort) => void; className: string; children: string }) {
  return (
    <th className={className}>
      <button className={`inline-flex items-center gap-1 font-medium hover:text-ink ${sort === id ? 'text-ink' : ''}`} onClick={() => setSort(id)} title={`Sort by ${children.toLowerCase()}`}>
        {children}
        <span className={sort === id ? '' : 'opacity-40'}>{sort === id ? '↓' : '↕'}</span>
      </button>
    </th>
  );
}

function TopPages({ pages }: { pages: TopPage[] }) {
  if (!pages.length) return <span className="text-stone-400">—</span>;
  return (
    <div className="space-y-0.5 text-sm">
      {pages.map((p) => (
        <div key={p.path} className="flex max-w-[260px] items-baseline gap-1.5">
          <span className="truncate" title={p.path}>{p.path}</span>
          {p.views > 1 && <span className="shrink-0 text-xs text-stone-400">×{p.views}</span>}
        </div>
      ))}
    </div>
  );
}

function Users({ search }: { search: string }) {
  const { site, q, reloadKey, money, openVisitor } = useDash();
  const [all, setAll] = useState(false);
  const [sort, setSort] = useState<UserSort>('recent');
  // '' = everyone, 'signed_in', or 'plan:<name>'. Only offered once the site sends identify().
  const [who, setWho] = useState('');
  const { data: groups } = useApi<{ signedIn: boolean; plans: string[] }>(`/api/sites/${site.id}/visitor-groups`, reloadKey);
  const { data } = useApi<any[]>(`/api/sites/${site.id}/visitors?${qs(q, { sort, who })}`, reloadKey);
  const showWho = !!groups && (groups.signedIn || groups.plans.length > 0);
  const controls = (
    <div className={`flex flex-wrap gap-2 px-3 pb-2 ${showWho ? '' : 'sm:hidden'}`}>
      {showWho && (
        <select className="input w-auto py-1.5" value={who} onChange={(e) => setWho(e.target.value)} aria-label="Show visitors">
          <option value="">Everyone</option>
          <option value="signed_in">Signed in</option>
          {groups.plans.map((p) => (
            <option key={p} value={`plan:${p}`}>
              {p.charAt(0).toUpperCase() + p.slice(1)}
            </option>
          ))}
        </select>
      )}
      {/* Phones have no column headers, so the sort is a menu. */}
      <select className="input w-auto py-1.5 sm:hidden" value={sort} onChange={(e) => setSort(e.target.value as UserSort)} aria-label="Sort visitors">
        {USER_SORTS.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
  if (!data) return <div className="h-40 animate-pulse" />;
  if (!data.length)
    return (
      <div>
        {controls}
        <div className="p-8 text-center text-sm text-stone-500">{who ? 'No one like that in this period.' : 'No visitors in this period.'}</div>
      </div>
    );
  const rows = data.filter((r) => matches(r, search) || (search && r.top_pages?.some((p: TopPage) => p.path.toLowerCase().includes(search.toLowerCase()))));
  const th = 'hidden pb-3 text-right sm:table-cell';
  return (
    <div className="overflow-x-auto">
      {controls}
      {/* Phones show Visitor (with its source and top page underneath) and Last seen; tapping a row opens the visitor. */}
      <table className="w-full text-[15px] sm:min-w-[960px]">
        <thead>
          <tr className="text-left text-sm text-stone-500">
            <th className="px-3 pb-3 font-medium">Visitor</th>
            <th className="hidden pb-3 font-medium sm:table-cell">Source</th>
            <th className="hidden pb-3 font-medium sm:table-cell">Top pages</th>
            <SortTh id="visits" sort={sort} setSort={setSort} className={th}>Visits</SortTh>
            <SortTh id="pages" sort={sort} setSort={setSort} className={th}>Pages</SortTh>
            <SortTh id="time" sort={sort} setSort={setSort} className={th}>Time</SortTh>
            <SortTh id="spent" sort={sort} setSort={setSort} className={th}>Spent</SortTh>
            <SortTh id="recent" sort={sort} setSort={setSort} className="px-3 pb-3 text-right">Last seen</SortTh>
          </tr>
        </thead>
        <tbody>
          {rows
            .slice(0, all || search ? undefined : 10)
            .map((r) => (
              <tr key={r.visitor_id} className="cursor-pointer border-t border-stone-100 align-top hover:bg-stone-50" onClick={() => openVisitor(r.visitor_id)}>
                <td className="px-3 py-3">
                  <VisitorCell
                    id={r.visitor_id}
                    name={r.name}
                    email={r.email}
                    country={r.country}
                    city={r.city}
                    device={r.device}
                    os={r.os}
                    browser={r.browser}
                    badge={
                      <>
                        <PlanBadge plan={r.plan} />
                        {r.spent > 0 && <span className="rounded-md border border-revenue/30 bg-revenueSoft/50 px-1.5 py-0.5 text-xs text-revenue">Customer</span>}
                      </>
                    }
                  />
                  <div className="ml-[42px] mt-1 flex items-center gap-1.5 text-sm text-stone-500 sm:hidden">
                    <SourceIcon source={r.source} domain={r.referrer_domain} /> {r.source}
                  </div>
                  {r.top_pages?.[0] && (
                    <div className="ml-[42px] mt-0.5 truncate text-sm text-stone-500 sm:hidden">
                      {r.top_pages[0].path}
                      {r.top_pages[0].views > 1 ? ` ×${r.top_pages[0].views}` : ''}
                    </div>
                  )}
                </td>
                <td className="hidden py-3 sm:table-cell">
                  <div className="flex items-center gap-2">
                    <SourceIcon source={r.source} domain={r.referrer_domain} /> {r.source}
                  </div>
                </td>
                <td className="hidden py-3 pr-3 sm:table-cell">
                  <TopPages pages={r.top_pages ?? []} />
                </td>
                <td className="hidden py-3 text-right sm:table-cell">{r.sessions}</td>
                <td className="hidden py-3 text-right sm:table-cell">{r.pageviews}</td>
                <td className="hidden py-3 text-right sm:table-cell">{fmtDuration(r.duration)}</td>
                <td className="hidden py-3 text-right sm:table-cell">{r.spent ? money(r.spent) : '—'}</td>
                <td className="whitespace-nowrap px-3 py-3 text-right text-stone-500">{fmtAgo(Date.now() - r.last_seen)} ago</td>
              </tr>
            ))}
        </tbody>
      </table>
      {!search && <ShowAll total={rows.length} shown={all ? rows.length : 10} onClick={() => setAll(true)} />}
    </div>
  );
}
