/**
 * Kinds of page, for ad revenue: an article and a league page on the same site earn very different amounts
 * per pageview (FanRanked, Sep-Dec 2026: articles ~$25-35 per 1,000 pageviews, rankings ~$15-20, league
 * pages ~$1-4). A page without its own ad history yet, such as an article published this morning, is
 * priced at its kind's rate instead of the whole site's.
 *
 * Patterns are SQLite GLOBs (case-sensitive, `*` any run, `?` one character) of at most 50 bytes (D1's
 * limit); the first kind with a matching pattern wins and anything unmatched is 'other'. Paths are matched
 * without their query. In code rather than site settings because only FanRanked uses it, like sections.ts.
 */
export interface PageType {
  name: string;
  patterns: string[];
}

const PAGE_TYPES: Record<string, PageType[]> = {
  'fanranked.com': [
    // Before the rankings: your own list carries no ads to speak of.
    { name: 'other', patterns: ['/rankings/mine', '/rankings/mine/*'] },
    { name: 'hub', patterns: ['/blog', '/football/articles'] },
    { name: 'article', patterns: ['/blog/?*', '/football/articles/?*', '/football/article/?*'] },
    {
      name: 'rankings',
      patterns: [
        '/rankings', '/rankings/*', '/dynasty-rankings', '/dynasty-rankings/*', '/keeper-rankings*',
        '/dynasty-consensus*', '/prospect-rankings*', '/fypd-rankings*', '/farm-system-rankings*', '/cheat-sheet*',
        '/projections*', '/ros-rankings*', '/player-values*', '/adp', '/adp/*',
        '/football/*rankings*', '/football/top-players*', '/football/player-values*', '/football/projections*',
      ],
    },
    { name: 'compare', patterns: ['/compare/?*-vs-?*', '/football/compare/?*-vs-?*'] },
    {
      name: 'tool',
      patterns: [
        '/trade', '/trade/*', '/football/trade*', '/mock-draft*', '/dynasty-startup-mock-draft*', '/streamers*',
        '/hitter-streamers*', '/football/waiver-radar*', '/waiver*', '/lineups*', '/live-draft*',
        '/football/start-sit*', '/mlb-trades*', '/mlb-free-agents*',
      ],
    },
    { name: 'player', patterns: ['/player/?*', '/players/?*', '/football/players/?*'] },
    {
      name: 'league',
      patterns: [
        '/leagues', '/leagues/*', '/football/leagues', '/football/leagues/*', '/football/playoffs*',
        '/connections*', '/football/connections*', '/football/playoff-draft*',
      ],
    },
    { name: 'home', patterns: ['/', '/football'] },
  ],
};

export const OTHER_PAGE_TYPE = 'other';

export const pageTypesFor = (domain: string): PageType[] => PAGE_TYPES[domain.replace(/^www\./, '').toLowerCase()] ?? [];

/** A GLOB as a RegExp with SQLite's meaning (`*` and `?` only; every other character is literal). */
function globRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\*?]/g, (c) => (c === '*' ? '.*' : c === '?' ? '.' : '\\' + c));
  return new RegExp(`^${body}$`, 's');
}

const compiled = new Map<string, { name: string; res: RegExp[] }[]>();

/** The kind of page a path (without its query) is, or null when the site has no kinds. */
export function pageTypeOf(domain: string, path: string): string | null {
  const types = pageTypesFor(domain);
  if (!types.length) return null;
  const key = domain.replace(/^www\./, '').toLowerCase();
  let list = compiled.get(key);
  if (!list) compiled.set(key, (list = types.map((t) => ({ name: t.name, res: t.patterns.map(globRegExp) }))));
  return list.find((t) => t.res.some((re) => re.test(path)))?.name ?? OTHER_PAGE_TYPE;
}

/** The same as pageTypeOf, as SQL on the path expression `col`; null when the site has no kinds. */
export function pageTypeSql(domain: string, col: string): string | null {
  const types = pageTypesFor(domain);
  if (!types.length) return null;
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const whens = types.map((t) => `WHEN ${t.patterns.map((p) => `${col} GLOB ${q(p)}`).join(' OR ')} THEN ${q(t.name)}`);
  return `CASE ${whens.join(' ')} ELSE ${q(OTHER_PAGE_TYPE)} END`;
}
