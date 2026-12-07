/** Data layer for the statistics page.
 *
 * Kept out of viewer/stats.ts so the arithmetic can be tested without parsing HTML: everything
 * here takes a D1 binding plus a StatsQuery and returns plain numbers.
 *
 * Usage and cost panels read `usage` + `sessions`. Block diagnostics read only the nightly
 * `session_rollup` publication, never raw `blocks`; their complete UTC day scope is explicit
 * and separate from the rolling usage window. Linked-child spend reuses the main usage scan.
 *
 * COST, measured against the production table (776k usage rows, 31k sessions, 30-day window)
 * rather than estimated. Three changes took the page from 5s+ to ~1.4s; each is commented where it
 * lives, and each was verified by running the query both ways:
 *
 *   | step                                    | slowest query | rows read |
 *   |-----------------------------------------|---------------|-----------|
 *   | one query per panel, no index hint       | 5063ms        | 1.07M     |
 *   | + INDEXED BY usage_ts                    | 634ms         | 884k      |
 *   | + one session-grained scan for 6 panels  | 1853ms        | 873k      |
 *   | + sessions joined in memory, all parallel| 1261ms        | 582k      |
 *
 * These usage-only measurements predate the block rollup reader. The usage queries run in
 * parallel; their total rows read per load was ~3.8M, of which the gap histogram's window
 * function was ~1.7M. Block diagnostics add a day-indexed rollup read, not a transcript scan.
 */
import { type CostByClass } from './pricing';
import { UNKNOWN_MODEL_LABEL, USAGE_TOKEN_SUMS_ONLY } from './usage-agg';
import { collectRollupStats, type SubagentSpend, type WasteStats } from './session-rollup-stats';

/** Ranges offered by the UI. `all` is included but is the only option that scans the whole
 * `usage` table on every panel, so it is never the default. */
export const RANGES = ['7d', '30d', '90d', 'all'] as const;
export type Range = (typeof RANGES)[number];
const RANGE_DAYS: Record<Range, number | null> = { '7d': 7, '30d': 30, '90d': 90, all: null };

/** Attribution dimensions. `project@branch` is the composite the wireframe argued for: branch
 * names are not unique across repos, so `main` alone would pool every project's trunk work. */
export const ATTRIBUTIONS = ['branch', 'project', 'model', 'harness', 'machine'] as const;
export type Attribution = (typeof ATTRIBUTIONS)[number];

const ATTRIBUTION_SQL: Record<Attribution, string> = {
  // COALESCE, not a bare column: a NULL group key is a real population (sessions with no branch
  // recorded), and leaving it NULL makes it invisible in a GROUP BY result the UI reads by name.
  branch: `COALESCE(s.project_name, '(no project)') || '@' || COALESCE(s.git_branch, '(no branch)')`,
  project: `COALESCE(s.project_name, '(no project)')`,
  model: `COALESCE(u.model, '${UNKNOWN_MODEL_LABEL}')`,
  harness: `COALESCE(s.harness, '(unknown)')`,
  machine: `COALESCE(s.machine_id, '(web — no machine)')`,
};

export interface StatsQuery {
  range: Range;
  by: Attribution;
  /** Ranking for model and session activity; omitted means most calls first. */
  rank?: 'calls' | 'cost';
  /** Whole-hour offset applied to `usage.ts` before extracting weekday/hour. UTC hours are
   * meaningless as a human schedule; see `rhythm`. */
  tzOffsetHours: number;
  harness?: string;
  model?: string;
  project?: string;
  machine?: string;
}

/** `prompt-log` is a synthetic harness whose single row spans months. It wins every ranking it
 * is allowed into and describes no session anyone worked in, so it is excluded from the whole
 * page rather than from each panel. */
const EXCLUDED_HARNESS = 'prompt-log';

/** How many excluded session ids may be bound before `filters` switches to the parameter-free
 * predicate. D1 caps a statement at 100 bound parameters; the window bounds and the four column
 * filters claim at most 6 of them, and the rest of the margin is there so the ceiling is a
 * deliberate choice rather than a cliff one more filter would push us over. */
export const MAX_EXCLUDED_BINDS = 80;

interface Filters {
  where: string;
  binds: unknown[];
  /** Whether any panel still needs the `sessions` join. See `usageFrom`. */
  needsSession: boolean;
  /** `INDEXED BY usage_ts` when the window is bounded, empty when it is not. */
  hint: string;
}

/** The FROM clause for a usage aggregate.
 *
 * Two things here are load-bearing for cost, both measured against the 776k-row production
 * table rather than guessed:
 *
 * 1. `INDEXED BY usage_ts`. Left to itself SQLite picks whichever index serves the GROUP BY —
 *    `usage_model`, typically — and then SCANS THE WHOLE TABLE, so the range filter bounds
 *    nothing. Measured: 5063ms / 1.07M rows read for one 30-day panel, against 634ms / 884k with
 *    the hint. The hint is applied ONLY when a bound exists: with `range=all` there is nothing to
 *    seek to, and forcing it would walk the index and fetch every row for no benefit.
 * 2. The `sessions` join is omitted when nothing needs it. It costs one lookup per usage row
 *    (884k rows read against 589k without), and with no filters set the only thing it provides is
 *    the prompt-log exclusion — which is 7 sessions out of 31k and cheaper to pass as literals.
 */
function usageFrom(f: Filters): string {
  return `FROM usage u ${f.hint} ${f.needsSession ? 'JOIN sessions s ON s.session_id = u.session_id' : ''}`;
}

/** WHERE clause shared by every panel, so a filter can never apply to some numbers on the page
 * and not others. `from`/`to` are ISO strings compared against `u.ts` lexicographically, which is
 * exact for the canonical `YYYY-MM-DDTHH:MM:SS.sssZ` the parsers write. */
function filters(
  q: StatsQuery,
  window: { from: string | null; to: string | null },
  opts: { excludedIds: string[]; sessionFilterMode: 'sql' | 'memory' },
): Filters {
  const binds: unknown[] = [];
  const terms: string[] = [];
  // Exactly ONE mechanism applies the session-column filters, chosen by the caller. The main scan
  // is grouped by session_id and filters against `sessionMeta` in memory, so it never joins; the
  // narrow panels return pre-aggregated shapes with no session left to filter on, so they join.
  // Running both would be two implementations of the same predicate — which is how they drift.
  const sql = opts.sessionFilterMode === 'sql';
  const needsSession = sql && (Boolean(q.harness) || Boolean(q.project) || Boolean(q.machine));

  if (needsSession) {
    terms.push(`COALESCE(s.harness, '') != '${EXCLUDED_HARNESS}'`);
  } else if (opts.excludedIds.length > MAX_EXCLUDED_BINDS) {
    // The id list is data-derived, so it is not bounded by anything we control. Past the bind
    // budget the whole page would start 500ing, so fall back to a predicate that costs no binds
    // at all. Correlated, hence the lookup per usage row the id list exists to avoid — but a slow
    // page beats a broken one, and this arm is unreachable until prompt-log sessions 15x.
    // Deliberately NOT `needsSession`: an inner join would also drop usage rows whose session was
    // deleted, which are real spend and belong in the totals.
    terms.push(`NOT EXISTS (SELECT 1 FROM sessions x WHERE x.session_id = u.session_id AND x.harness = '${EXCLUDED_HARNESS}')`);
  } else if (opts.excludedIds.length) {
    // The join's only remaining job on an unfiltered page. Bound, not interpolated, and the id
    // set is resolved once from a 3ms scan of `sessions` — there are 7 of them.
    const start = binds.length;
    binds.push(...opts.excludedIds);
    terms.push(`u.session_id NOT IN (${opts.excludedIds.map((_, i) => `?${start + i + 1}`).join(',')})`);
  }

  if (window.from) {
    binds.push(window.from);
    terms.push(`u.ts >= ?${binds.length}`);
  }
  if (window.to) {
    binds.push(window.to);
    terms.push(`u.ts < ?${binds.length}`);
  }
  for (const [col, val] of [
    ['s.harness', sql ? q.harness : undefined],
    // `u.model` is a usage column, so it stays in SQL either way -- filtering it there shrinks
    // the scan rather than discarding rows after paying for them.
    ['u.model', q.model],
    ['s.project_name', sql ? q.project : undefined],
    ['s.machine_id', sql ? q.machine : undefined],
  ] as const) {
    if (!val) continue;
    if (col === 'u.model' && val === UNKNOWN_MODEL_LABEL) {
      terms.push('u.model IS NULL');
      continue;
    }
    binds.push(val);
    terms.push(`${col} = ?${binds.length}`);
  }
  return {
    where: terms.length ? `WHERE ${terms.join(' AND ')}` : '',
    binds,
    needsSession,
    hint: window.from || window.to ? 'INDEXED BY usage_ts' : '',
  };
}

export interface SessionMeta {
  harness: string | null;
  machine_id: string | null;
  project_name: string | null;
  git_branch: string | null;
  parent_session_id: string | null;
}

/** Prompt-log session ids, fetched via the `sessions_facets` index (~7 rows instead of scanning
 * all 66k sessions up front). */
async function excludedSessionIds(db: D1Database): Promise<string[]> {
  const rows = await db
    .prepare(`SELECT session_id FROM sessions WHERE harness = ?1`)
    .bind(EXCLUDED_HARNESS)
    .all<{ session_id: string }>();
  return (rows.results ?? []).map((r) => r.session_id);
}

const SESSION_META_CHUNK = 500;
const SESSION_META_FULL_SCAN_THRESHOLD = 5000;

/** Attribution columns for ONLY the sessions present in `mainScan`, fetched in one D1 batch via
 * `json_each` PK lookups instead of scanning and transferring all 66k sessions on every load.
 * Falls back to a single table scan when `sessionIds` exceeds `SESSION_META_FULL_SCAN_THRESHOLD`
 * (e.g. `range=all`) to keep batch payload size and B-tree seeks bounded.
 * `title` is deliberately NOT selected: only twelve rows need it, and `topSessions` fetches those. */
async function sessionMetaForIds(db: D1Database, sessionIds: readonly string[]): Promise<Map<string, SessionMeta>> {
  const map = new Map<string, SessionMeta>();
  if (sessionIds.length === 0) return map;
  if (sessionIds.length > SESSION_META_FULL_SCAN_THRESHOLD) {
    const res = await db
      .prepare(`SELECT session_id, harness, machine_id, project_name, git_branch, parent_session_id FROM sessions`)
      .all<{ session_id: string } & SessionMeta>();
    for (const r of res.results ?? []) {
      map.set(r.session_id, {
        harness: r.harness,
        machine_id: r.machine_id,
        project_name: r.project_name,
        git_branch: r.git_branch,
        parent_session_id: r.parent_session_id,
      });
    }
    return map;
  }
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < sessionIds.length; i += SESSION_META_CHUNK) {
    const chunk = sessionIds.slice(i, i + SESSION_META_CHUNK);
    statements.push(
      db.prepare(
        `SELECT s.session_id, s.harness, s.machine_id, s.project_name, s.git_branch, s.parent_session_id
           FROM json_each(?1) j
           JOIN sessions s ON s.session_id = j.value`,
      ).bind(JSON.stringify(chunk)),
    );
  }
  const results = statements.length === 1
    ? [await statements[0]!.all<{ session_id: string } & SessionMeta>()]
    : await db.batch<{ session_id: string } & SessionMeta>(statements);
  for (const res of results) {
    for (const r of res.results ?? []) {
      map.set(r.session_id, {
        harness: r.harness,
        machine_id: r.machine_id,
        project_name: r.project_name,
        git_branch: r.git_branch,
        parent_session_id: r.parent_session_id,
      });
    }
  }
  return map;
}

/** The half-open window a range covers, plus the equally-sized window immediately before it.
 *
 * `now` is injected rather than read from Date.now() so the tests are not time-dependent — a
 * range test that silently passes because the fixture happens to be inside today's 7 days is
 * exactly the kind of test this repo has already had to rewrite once.
 */
export function windows(range: Range, now: Date): { current: Window; prior: Window } {
  const days = RANGE_DAYS[range];
  if (days === null) return { current: { from: null, to: null }, prior: { from: null, to: null } };
  const to = now.toISOString();
  const from = new Date(now.getTime() - days * 86_400_000).toISOString();
  const priorFrom = new Date(now.getTime() - 2 * days * 86_400_000).toISOString();
  return { current: { from, to }, prior: { from: priorFrom, to: from } };
}

export interface Window {
  from: string | null;
  to: string | null;
}

/** A group of usage rows that all share a model, a rate epoch and a token-class shape, folded
 * into dollars. Every panel below reduces over rows of this type. */
interface PricedGroup {
  key: string | null;
  calls: number;
  pricedCalls: number;
  usd: number;
  unpricedCalls: number;
  /** Calls whose total is known but whose class split is not yet stored. See the scan. */
  staleBreakdownCalls: number;
  byClass: CostByClass;
  tokens: { input: number; output: number; cacheRead: number; cw5: number; cw1h: number };
}

function emptyGroup(key: string | null): PricedGroup {
  return {
    key,
    calls: 0,
    pricedCalls: 0,
    usd: 0,
    unpricedCalls: 0,
    staleBreakdownCalls: 0,
    byClass: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
    tokens: { input: 0, output: 0, cacheRead: 0, cw5: 0, cw1h: 0 },
  };
}

/** Fold already-priced rows into one entry per key.
 *
 * Every dollar here is read, never computed. Each `usage` row was priced individually by the
 * pricing pass — at its own model, its own rate epoch, its own token shape — so summing across
 * any grouping is exact, and this function needs to know nothing about rates.
 *
 * That is the whole reason the read path can group by what the page shows rather than by what
 * `costOfUsage` is defined on. It used to call `costOfUsage` per row, which forced the scan above
 * to carry the pricing unit and forced every group to be one that could have been a single call.
 *
 * The key comes from a selector rather than a `key` field on the row: the same scan is folded four
 * different ways, and materialising a keyed copy of it per fold would be four extra copies of the
 * scan on a fixed Worker memory ceiling, to carry one string each.
 */
function foldByKey<T extends ScanRow>(
  rows: T[],
  keyOf: (row: T) => string | null,
): Map<string | null, PricedGroup> {
  const out = new Map<string | null, PricedGroup>();
  for (const r of rows) {
    // Keyed by VALUE, not String(key): a NULL key and a key whose literal text is "null" both
    // stringify the same and would merge two different populations into one row.
    const key = keyOf(r) ?? null;
    const g = out.get(key) ?? emptyGroup(key);
    g.calls += Number(r.calls ?? 0);
    g.pricedCalls += Number(r.priced_calls ?? 0);
    g.usd += Number(r.usd ?? 0);
    g.byClass.input += Number(r.usd_input ?? 0);
    g.byClass.output += Number(r.usd_output ?? 0);
    g.byClass.cacheRead += Number(r.usd_cache_read ?? 0);
    g.byClass.cacheWrite5m += Number(r.usd_cache_write_5m ?? 0);
    g.byClass.cacheWrite1h += Number(r.usd_cache_write_1h ?? 0);
    g.tokens.input += Number(r.input_tokens ?? 0);
    g.tokens.output += Number(r.output_tokens ?? 0);
    g.tokens.cacheRead += Number(r.cache_read_tokens ?? 0);
    g.tokens.cw5 += Number(r.cache_creation_5m_tokens ?? 0);
    g.tokens.cw1h += Number(r.cache_creation_1h_tokens ?? 0);
    g.unpricedCalls += Number(r.unpriced_calls ?? 0);
    g.staleBreakdownCalls += Number(r.stale_breakdown_calls ?? 0);
    out.set(key, g);
  }
  return out;
}

/** The one usage scan the page is built on.
 *
 * Grouped at (session, model, depth band) — the finest grain any panel actually displays. Six
 * panels are derived in memory instead of costing a scan each: ledger, token economics, session
 * shape, model fit, attribution and outliers. Session attributes are joined in from `sessionMeta`
 * afterwards rather than by SQL; see that function for the measurement.
 *
 * It used to be grouped at (session, model, RATE EPOCH, band, TOKEN SHAPE) — two extra dimensions
 * that no panel shows. They were there because `costOfUsage` is defined on them: a group handed to
 * it has to be one that could have been a single call, or it gets priced at a rate applying to
 * only part of itself. So the read path carried the pricing unit, fanned every group out across
 * six shape booleans, and re-derived dollars in JS on every load.
 *
 * Now that each turn stores its own cost and its own class breakdown, none of that is needed here:
 * SUM is exact over any grouping, because the summands were each priced individually at write
 * time. The epoch and shape columns are gone, the fan-out with them, and `costOfUsage` is off the
 * read path entirely.
 *
 * `unpriced_calls` is counted here rather than inferred from a NULL total: SUM skips NULLs, so a
 * group of entirely unpriceable rows and a group of genuinely free ones both sum to nothing, and
 * only this count distinguishes "we could not price this" from "this was free". Sentinel models
 * are excluded from it — they store a real 0 and were never coverage we failed to achieve.
 *
 * The session columns are bare in a GROUP BY that includes `session_id`, which is legal in SQLite
 * and unambiguous here: they are functionally dependent on the session, so every row folded into
 * a group carries the same value.
 */
async function mainScan(db: D1Database, f: Filters): Promise<MainRow[]> {
  const rows = await db
    .prepare(
      `SELECT u.session_id AS session_id,
              u.model AS model,
              ${DEPTH_CASE} AS band,
              MIN(u.ts) AS min_ts,
              MAX(u.ts) AS max_ts,
              COUNT(*) AS calls,
              COUNT(u.usd) AS priced_calls,
              SUM(u.usd) AS usd,
              SUM(u.usd_input) AS usd_input,
              SUM(u.usd_output) AS usd_output,
              SUM(u.usd_cache_read) AS usd_cache_read,
              SUM(u.usd_cache_write_5m) AS usd_cache_write_5m,
              SUM(u.usd_cache_write_1h) AS usd_cache_write_1h,
              SUM(CASE WHEN u.usd IS NULL AND COALESCE(u.model, '') NOT GLOB '<*' THEN 1 ELSE 0 END)
                AS unpriced_calls,
              -- Rows that HAVE a total but not yet the five-way split: priced by an older pricing
              -- version, awaiting re-pricing. Their class amounts sum as 0, which is
              -- indistinguishable from free -- the exact confusion this codebase refuses to make
              -- elsewhere by keeping NULL distinct from 0. Counted so the page can decline to show
              -- a breakdown it cannot yet compute, rather than show a wrong one confidently.
              SUM(CASE WHEN u.usd IS NOT NULL AND u.usd_input IS NULL THEN 1 ELSE 0 END)
                AS stale_breakdown_calls,
              ${USAGE_TOKEN_SUMS_ONLY}
       ${usageFrom(f)}
       ${f.where}
       GROUP BY u.session_id, u.model, band`,
    )
    .bind(...f.binds)
    .all<MainRow>();
  return rows.results ?? [];
}

/** One row of the main scan: a (session, model, band) group with its costs already summed. */
interface ScanRow {
  calls: number;
  priced_calls: number;
  usd: number | null;
  usd_input: number | null;
  usd_output: number | null;
  usd_cache_read: number | null;
  usd_cache_write_5m: number | null;
  usd_cache_write_1h: number | null;
  unpriced_calls: number;
  stale_breakdown_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_5m_tokens: number;
  cache_creation_1h_tokens: number;
  model: string | null;
}

interface MainRow extends ScanRow {
  session_id: string;
  band: string | null;
  min_ts: string | null;
  max_ts: string | null;
  /** Attached from `sessionMetaForIds` after the scan, never selected in SQL. */
  meta?: SessionMeta;
}

/** Totals-only scan, for the prior comparison window.
 *
 * One number, so this is now a plain aggregate over the stored per-turn cost rather than a
 * grouped scan folded through `costOfUsage` in JS. It used to have to reproduce the whole pricing
 * unit — epoch, shape booleans, six clamped token sums, 30 groups — for the sole purpose of
 * arriving at a single dollar figure.
 *
 * Measured on production over the same June window, old form against new:
 *
 *   | form                                    | time  | rows read |
 *   |-----------------------------------------|-------|-----------|
 *   | grouped by pricing unit, priced in JS   | 359ms | 240,869   |
 *   | SUM(u.usd)                              |  56ms | 120,435   |
 *
 * `SUM` skips NULLs. Counting both all calls and non-NULL costs in this same scan lets the
 * comparison distinguish a complete zero from an unknown or partial subtotal. */
async function windowTotal(
  db: D1Database,
  f: Filters,
): Promise<{ usd: number; calls: number; pricedCalls: number }> {
  const row = await db
    .prepare(`SELECT SUM(u.usd) AS usd, COUNT(*) AS calls, COUNT(u.usd) AS priced_calls ${usageFrom(f)} ${f.where}`)
    .bind(...f.binds)
    .first<{ usd: number | null; calls: number; priced_calls: number }>();
  return { usd: Number(row?.usd ?? 0), calls: Number(row?.calls ?? 0), pricedCalls: Number(row?.priced_calls ?? 0) };
}

function totalOf(groups: Map<string | null, PricedGroup>): PricedGroup {
  const t = emptyGroup(null);
  for (const g of groups.values()) {
    t.calls += g.calls;
    t.pricedCalls += g.pricedCalls;
    t.usd += g.usd;
    t.unpricedCalls += g.unpricedCalls;
    t.staleBreakdownCalls += g.staleBreakdownCalls;
    for (const k of Object.keys(t.byClass) as Array<keyof CostByClass>) t.byClass[k] += g.byClass[k];
    for (const k of Object.keys(t.tokens) as Array<keyof PricedGroup['tokens']>) t.tokens[k] += g.tokens[k];
  }
  return t;
}

export interface Stats {
  window: Window;
  activity: {
    models: number;
    /** Raw counters: input may include cache tokens, depending on provider accounting. */
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  ledger: Ledger;
  classes: ClassRow[];
  depth: DepthRow[];
  gaps: GapRow[];
  attribution: AttributionRow[];
  rhythm: RhythmCell[];
  models: ModelRow[];
  outliers: OutlierRow[];
  waste: WasteStats;
}

export interface Ledger {
  usd: number;
  priorUsd: number;
  priorCalls: number;
  priorPricedCalls: number;
  calls: number;
  pricedCalls: number;
  sessions: number;
  activeHours: number;
  unpricedCalls: number;
  /** Calls whose dollar total is known but whose class split is not yet stored, because they were
   * priced by an older pricing version and the re-pricing pass has not reached them. Non-zero only
   * during a backfill. The token-economics panel and `cacheShare` are derived from the split, so
   * they are NOT meaningful while this is non-zero — the page says so rather than showing a
   * confidently wrong breakdown. */
  staleBreakdownCalls: number;
  /** Share of dollars spent on cache reads + writes. The number the wireframe argued replaces
   * "$/day": it says how much of the bill is context you are re-sending rather than new work. */
  cacheShare: number;
}

export interface ClassRow {
  label: string;
  tokens: number;
  usd: number;
}

export interface DepthRow {
  label: string;
  /** Mean dollars per priced call in this band. Unknown costs are excluded from the denominator;
   * zero is the numerical fallback when pricedCalls is zero, not a claim that those calls were free. */
  usdPerCall: number;
  calls: number;
  pricedCalls: number;
  sessions: number;
}

export interface GapRow {
  label: string;
  turns: number;
  /** Whether a 5-minute cache entry would already have expired across this gap. */
  overFiveMin: boolean;
}

export interface AttributionRow {
  key: string;
  usd: number;
  calls: number;
  pricedCalls: number;
  sessions: number;
}

export interface RhythmCell {
  dow: number;
  hour: number;
  calls: number;
}

export interface ModelRow {
  model: string;
  usd: number;
  calls: number;
  pricedCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessions: number;
  usdPerCall: number;
  callsPerSession: number;
  /** Complete-day rollup tool calls / distinct assistant turns, unavailable without a denominator. */
  toolCallsPerTurn: number | null;
}

export interface OutlierRow {
  sessionId: string;
  title: string | null;
  branch: string | null;
  harness: string | null;
  usd: number;
  calls: number;
  pricedCalls: number;
  inputTokens: number;
  outputTokens: number;
}

/** Turn-depth bands describe position within a session, not measured context size.
 * Bounds are literals in SQL, never bound parameters: they are part of the CASE structure,
 * not user input. */
const DEPTH_BANDS: ReadonlyArray<{ label: string; min: number; max: number | null }> = [
  { label: '1–5', min: 0, max: 5 },
  { label: '6–15', min: 5, max: 15 },
  { label: '16–30', min: 15, max: 30 },
  { label: '31–60', min: 30, max: 60 },
  { label: '61–100', min: 60, max: 100 },
  { label: '101–200', min: 100, max: 200 },
  { label: '200+', min: 200, max: null },
];

const DEPTH_CASE = `CASE ${DEPTH_BANDS.map(
  (b) => `WHEN u.turn_index >= ${b.min}${b.max === null ? '' : ` AND u.turn_index < ${b.max}`} THEN '${b.label}'`,
).join(' ')} END`;

/** Inter-turn gap bands, in seconds. The 5-minute line is the one that matters: a 1h cache write
 * costs 2.0x base input where a 5m write costs 1.25x, so the extra premium only buys something
 * when the next turn lands AFTER the 5m entry would have expired. */
const GAP_BANDS: ReadonlyArray<{ label: string; max: number | null }> = [
  { label: '<15s', max: 15 },
  { label: '15–30s', max: 30 },
  { label: '30–60s', max: 60 },
  { label: '1–2m', max: 120 },
  { label: '2–5m', max: 300 },
  { label: '5–10m', max: 600 },
  { label: '10–30m', max: 1800 },
  { label: '30–60m', max: 3600 },
  { label: '>1h', max: null },
];
const FIVE_MIN_S = 300;

export async function collectStats(db: D1Database, q: StatsQuery, now: Date): Promise<Stats> {
  const w = windows(q.range, now);
  // No `loadPrices` here any more. The catalog was loaded on every page load solely to feed
  // `costOfUsage` and to build the epoch CASE; with costs stored, the read path needs no rates at
  // all, and that is one query and one round trip gone from every request.
  const excludedIds = await excludedSessionIds(db);

  // The main scan never joins: it is grouped by session_id, so session-column filters are applied
  // against `meta` afterwards. The narrow panels return pre-aggregated shapes with no session left
  // to filter on later, so those join `sessions` only when a session-column filter is active.
  const main = filters(q, w.current, { excludedIds, sessionFilterMode: 'memory' });
  const narrow = filters(q, w.current, { excludedIds, sessionFilterMode: 'sql' });
  const priorF = filters(q, w.prior, { excludedIds, sessionFilterMode: 'sql' });

  // Session counts and active-hours are derived directly from mainScan's MIN/MAX(u.ts) instead of
  // running a fifth full scan of `usage` + `sessions` (which tripped D1's 10s overload window).
  // Chain sessionMetaForIds directly off mainScan so its RTT overlaps with gapHistogram and rhythm2d.
  const mainWithMeta = mainScan(db, main).then(async (scan) => {
    const uniqueScanSessionIds = [...new Set(scan.map((r) => r.session_id))];
    const meta = await sessionMetaForIds(db, uniqueScanSessionIds);
    return { scan, meta };
  });
  const [{ scan, meta }, gaps, rhythm, prior] = await Promise.all([
    mainWithMeta,
    gapHistogram(db, narrow),
    rhythm2d(db, narrow, q.tzOffsetHours),
    // `all` has no prior window to compare against, and running the query anyway would scan the
    // whole table again to produce a number the UI then refuses to show.
    w.prior.from ? windowTotal(db, priorF) : Promise.resolve({ usd: 0, calls: 0, pricedCalls: 0 }),
  ]);

  const rows = scan
    .map((r) => ({ ...r, meta: meta.get(r.session_id) }))
    // Session-column filters, applied here rather than in SQL. `meta` is undefined only for a
    // usage row whose session was deleted; such a row can satisfy no session filter, and counting
    // it under an unfiltered view is correct — its tokens were still burned.
    .filter((r) => matchesSessionFilters(r.meta, q));

  const counts = computeSessionCounts(rows);

  const byModel = foldByKey(rows, (r) => r.model ?? null);
  const byBand = foldByKey(rows, (r) => r.band ?? null);
  const bySession = foldByKey(rows, (r) => r.session_id);
  const byAttr = foldByKey(rows, (r) => attributionKey(r, q.by));
  const total = totalOf(byModel);

  // Distinct sessions per model and per depth band, counted over the same rows the dollars came
  // from. A separate COUNT(DISTINCT) query would be a second scan AND could disagree with these
  // totals if the two ever drifted apart on filters.
  const sessionsPerModel = distinctSessions(rows, (r) => r.model ?? null);
  const sessionsPerBand = distinctSessions(rows, (r) => r.band ?? null);
  const sessionsPerAttr = distinctSessions(rows, (r) => attributionKey(r, q.by));

  const cacheUsd = total.byClass.cacheRead + total.byClass.cacheWrite5m + total.byClass.cacheWrite1h;
  const usageSessionIds = new Set<string>();
  const children = new Set<string>();
  const parents = new Set<string>();
  const subagentSpend: SubagentSpend = { usd: 0, calls: 0, pricedCalls: 0, sessions: 0, parents: 0 };
  for (const row of rows) {
    if (row.meta) usageSessionIds.add(row.session_id);
    // Each main-scan group is consumed exactly once. A grandchild is its own direct child row,
    // never recursively added to the parent's subtotal. Only the child's filters apply: a parent
    // may lie outside this window or no longer have metadata without erasing the recorded link.
    if (!row.meta?.parent_session_id) continue;
    children.add(row.session_id);
    parents.add(row.meta.parent_session_id);
    subagentSpend.usd += row.usd ?? 0;
    subagentSpend.calls += row.calls;
    subagentSpend.pricedCalls += row.priced_calls;
  }
  subagentSpend.sessions = children.size;
  subagentSpend.parents = parents.size;
  const [rollup, outliers] = await Promise.all([
    collectRollupStats(db, q, w.current, now, usageSessionIds),
    topSessions(db, bySession, rows, q.rank),
  ]);

  return {
    window: w.current,
    waste: {
      range: rollup.range,
      coverage: rollup.coverage,
      diagnostics: rollup.diagnostics,
      subagentSpend,
    },
    activity: {
      models: byModel.size,
      inputTokens: total.tokens.input,
      outputTokens: total.tokens.output,
      cacheReadTokens: total.tokens.cacheRead,
      cacheWriteTokens: total.tokens.cw5 + total.tokens.cw1h,
    },
    ledger: {
      usd: total.usd,
      priorUsd: prior.usd,
      priorCalls: prior.calls,
      priorPricedCalls: prior.pricedCalls,
      calls: total.calls,
      pricedCalls: total.pricedCalls,
      sessions: counts.sessions,
      activeHours: counts.activeSeconds / 3600,
      unpricedCalls: total.unpricedCalls,
      staleBreakdownCalls: total.staleBreakdownCalls,
      // Suppressed rather than approximated while any row's split is missing: a cache share
      // computed from a partial breakdown is not a rough number, it is a number that drifts toward
      // 0 in proportion to how much of the corpus has not been re-priced yet.
      cacheShare: total.staleBreakdownCalls === 0 && total.usd > 0 ? cacheUsd / total.usd : 0,
    },
    classes: [
      { label: 'Cache read', tokens: total.tokens.cacheRead, usd: total.byClass.cacheRead },
      { label: 'Cache write 5m', tokens: total.tokens.cw5, usd: total.byClass.cacheWrite5m },
      { label: 'Cache write 1h', tokens: total.tokens.cw1h, usd: total.byClass.cacheWrite1h },
      { label: 'Input', tokens: total.tokens.input, usd: total.byClass.input },
      { label: 'Output', tokens: total.tokens.output, usd: total.byClass.output },
    ],
    depth: DEPTH_BANDS.map((b) => {
      const g = byBand.get(b.label);
      const calls = g?.calls ?? 0;
      const pricedCalls = g?.pricedCalls ?? 0;
      return {
        label: b.label,
        calls,
        pricedCalls,
        usdPerCall: pricedCalls > 0 ? (g?.usd ?? 0) / pricedCalls : 0,
        sessions: sessionsPerBand.get(b.label) ?? 0,
      };
    }),
    gaps,
    attribution: [...byAttr.values()]
      .map((g) => ({
        key: g.key ?? '(none)',
        usd: g.usd,
        calls: g.calls,
        pricedCalls: g.pricedCalls,
        sessions: sessionsPerAttr.get(g.key ?? null) ?? 0,
      }))
      .sort((a, b) => b.usd - a.usd || b.calls - a.calls)
      .slice(0, ATTRIBUTION_LIMIT),
    rhythm,
    models: [...byModel.values()]
      .sort((a, b) => compareRank(a, b, q.rank))
      .slice(0, MODEL_LIMIT)
      .map((g) => {
        const sessions = sessionsPerModel.get(g.key ?? null) ?? 0;
        return {
          model: g.key ?? UNKNOWN_MODEL_LABEL,
          usd: g.usd,
          calls: g.calls,
          pricedCalls: g.pricedCalls,
          inputTokens: g.tokens.input,
          outputTokens: g.tokens.output,
          cacheReadTokens: g.tokens.cacheRead,
          cacheWriteTokens: g.tokens.cw5 + g.tokens.cw1h,
          sessions,
          usdPerCall: g.pricedCalls > 0 ? g.usd / g.pricedCalls : 0,
          callsPerSession: sessions > 0 ? g.calls / sessions : 0,
          toolCallsPerTurn: rollup.modelToolCallsPerTurn.get(g.key ?? UNKNOWN_MODEL_LABEL) ?? null,
        };
      }),
    outliers,
  };
}

/** The session-column half of the filter set, applied in memory so the main scan can skip the
 * join. Kept beside `filters()` in behaviour: an unset filter matches everything. */
function matchesSessionFilters(m: SessionMeta | undefined, q: StatsQuery): boolean {
  if (q.harness && m?.harness !== q.harness) return false;
  if (q.project && m?.project_name !== q.project) return false;
  if (q.machine && m?.machine_id !== q.machine) return false;
  return true;
}

const ATTRIBUTION_LIMIT = 12;
const MODEL_LIMIT = 8;


/** Numeric ties resolve by the raw group key, independent of query order or locale. */
function compareRank(a: PricedGroup, b: PricedGroup, rank: StatsQuery['rank']): number {
  const numeric = rank === 'cost' ? b.usd - a.usd || b.calls - a.calls : b.calls - a.calls || b.usd - a.usd;
  if (numeric) return numeric;
  if (a.key === b.key) return 0;
  if (a.key === null) return -1;
  if (b.key === null) return 1;
  return a.key < b.key ? -1 : 1;
}
/** The attribution key for a row, chosen in memory so all five dimensions come off one scan. */
function attributionKey(r: MainRow, by: Attribution): string {
  const project = r.meta?.project_name ?? '(no project)';
  if (by === 'project') return project;
  // Branch names are not unique across repos, so a bare `main` would pool every project's trunk
  // work into one row. The composite is the smallest key that does not lie.
  if (by === 'branch') return `${project}@${r.meta?.git_branch ?? '(no branch)'}`;
  if (by === 'model') return r.model ?? UNKNOWN_MODEL_LABEL;
  if (by === 'harness') return r.meta?.harness ?? '(unknown)';
  return r.meta?.machine_id ?? '(web — no machine)';
}

function distinctSessions(rows: MainRow[], key: (r: MainRow) => string | null): Map<string | null, number> {
  const seen = new Map<string | null, Set<string>>();
  for (const r of rows) {
    const k = key(r);
    const set = seen.get(k) ?? new Set<string>();
    set.add(r.session_id);
    seen.set(k, set);
  }
  return new Map([...seen].map(([k, v]) => [k, v.size]));
}

/** Parse a SQLite ISO timestamp as UTC epoch ms, matching SQLite `julianday()` even on bare
 * timestamps without a `Z` or `±HH:MM` suffix (which JS `Date.parse` treats as local time). */
function parseSqliteUtcMs(ts: string): number {
  const trimmed = ts.trim();
  const iso = trimmed.includes(' ') ? trimmed.replace(' ', 'T') : trimmed;
  const hasTime = iso.includes('T');
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso);
  return Date.parse(hasTime && !hasTz ? `${iso}Z` : iso);
}

/** Wall-clock session count and active seconds derived from `mainScan` rows, eliminating a
 * redundant full scan of `usage` + `sessions`. Only metadata-backed sessions are counted, matching
 * the previous `JOIN sessions s` query. */
function computeSessionCounts(rows: readonly MainRow[]): { sessions: number; activeSeconds: number } {
  const spans = new Map<string, { min: string | null; max: string | null }>();
  for (const r of rows) {
    if (!r.meta) continue;
    let span = spans.get(r.session_id);
    if (!span) {
      span = { min: r.min_ts, max: r.max_ts };
      spans.set(r.session_id, span);
      continue;
    }
    if (r.min_ts !== null && (span.min === null || r.min_ts < span.min)) span.min = r.min_ts;
    if (r.max_ts !== null && (span.max === null || r.max_ts > span.max)) span.max = r.max_ts;
  }
  let activeSeconds = 0;
  for (const span of spans.values()) {
    if (span.min === null || span.max === null) continue;
    const minMs = parseSqliteUtcMs(span.min);
    const maxMs = parseSqliteUtcMs(span.max);
    if (Number.isFinite(minMs) && Number.isFinite(maxMs) && maxMs > minMs) {
      activeSeconds += (maxMs - minMs) / 1000;
    }
  }
  return { sessions: spans.size, activeSeconds };
}

/** Histogram of the gap between consecutive turns of a session.
 *
 * Ordered by `turn_index`, not by `ts`: turn_index is the transcript's own order and is NOT
 * NULL, whereas ts is nullable and can be non-monotonic in a resumed session. A NULL ts on
 * either side yields a NULL gap, which is excluded rather than counted as zero.
 */
async function gapHistogram(db: D1Database, f: Filters): Promise<GapRow[]> {
  const cases = GAP_BANDS.map((b) => (b.max === null ? `ELSE '${b.label}'` : `WHEN gap < ${b.max} THEN '${b.label}'`));
  const rows = await db
    .prepare(
      `WITH steps AS (
         SELECT (julianday(u.ts) - julianday(LAG(u.ts) OVER (PARTITION BY u.session_id ORDER BY u.turn_index))) * 86400
                  AS gap
         ${usageFrom(f)}
         ${f.where}
       )
       SELECT CASE ${cases.join(' ')} END AS band, COUNT(*) AS turns
       FROM steps
       -- A negative gap means the transcript's turn order disagrees with its timestamps; it is
       -- not a zero-second gap and must not land in the '<15s' band, which is what drives the
       -- "your 1h writes are wasted" reading.
       WHERE gap IS NOT NULL AND gap >= 0
       GROUP BY band`,
    )
    .bind(...f.binds)
    .all<{ band: string; turns: number }>();
  const byBand = new Map((rows.results ?? []).map((r) => [r.band, Number(r.turns ?? 0)]));
  return GAP_BANDS.map((b) => ({
    label: b.label,
    turns: byBand.get(b.label) ?? 0,
    overFiveMin: b.max === null || b.max > FIVE_MIN_S,
  }));
}

/** Weekday x hour turn counts, shifted into the viewer's timezone.
 *
 * Turns, not dollars: the question is when you work, and a cost heatmap at hour resolution
 * would fan the (model, epoch, shape) grouping across 168 cells for no extra insight.
 */
async function rhythm2d(db: D1Database, f: Filters, tzOffsetHours: number): Promise<RhythmCell[]> {
  // Interpolated, so it is forced to an integer in [-14, 14] first -- SQLite modifiers are
  // strings and this one sits inside the SQL text, not a bind slot.
  const offset = Math.trunc(Math.min(14, Math.max(-14, Number.isFinite(tzOffsetHours) ? tzOffsetHours : 0)));
  const shift = `'${offset >= 0 ? '+' : '-'}${Math.abs(offset)} hours'`;
  const where = f.where
    ? `${f.where} AND u.ts IS NOT NULL AND strftime('%w', u.ts) IS NOT NULL`
    : `WHERE u.ts IS NOT NULL AND strftime('%w', u.ts) IS NOT NULL`;
  const rows = await db
    .prepare(
      `SELECT CAST(strftime('%w', u.ts, ${shift}) AS INTEGER) AS dow,
              CAST(strftime('%H', u.ts, ${shift}) AS INTEGER) AS hour,
              COUNT(*) AS calls
       ${usageFrom(f)}
       ${where}
       GROUP BY dow, hour`,
    )
    .bind(...f.binds)
    .all<{ dow: number; hour: number; calls: number }>();
  return (rows.results ?? []).map((r) => ({ dow: Number(r.dow), hour: Number(r.hour), calls: Number(r.calls ?? 0) }));
}

const OUTLIER_LIMIT = 12;

/** Highest-ranked sessions in the window, with enough identity to link to their transcripts. */
async function topSessions(
  db: D1Database,
  bySession: Map<string | null, PricedGroup>,
  rows: MainRow[],
  rank: StatsQuery['rank'],
): Promise<OutlierRow[]> {
  // Metadata-less usage still belongs in totals, but cannot link to a transcript. Exclude it
  // before sorting and limiting so expensive orphan rows cannot displace real sessions.
  const attrs = new Map(rows.filter((r) => r.meta !== undefined).map((r) => [r.session_id, r]));
  const top = [...bySession.values()]
    .filter((g) => g.key !== null && attrs.has(g.key))
    .sort((a, b) => compareRank(a, b, rank))
    .slice(0, OUTLIER_LIMIT);
  const ids = top.map((g) => g.key).filter((k): k is string => k !== null);
  if (!ids.length) return [];
  // Only titles are fetched, and only for the twelve rows actually shown. Carrying
  // `first_interaction_title` through the main scan would attach a long string to every one of its
  // ~32k groups in order to display twelve of them.
  // OMP's title is authoritative JSONL metadata; every other harness keeps the derived-first
  // precedence used by the viewer.
  const meta = await db
    .prepare(
      `SELECT session_id,
              CASE WHEN harness = 'omp'
                   THEN COALESCE(NULLIF(title, ''), NULLIF(first_interaction_title, ''))
                   ELSE COALESCE(NULLIF(first_interaction_title, ''), NULLIF(title, ''))
              END AS title
       FROM sessions WHERE session_id IN (${ids.map((_, i) => `?${i + 1}`).join(',')})`,
    )
    .bind(...ids)
    .all<{ session_id: string; title: string | null }>();
  const titles = new Map((meta.results ?? []).map((r) => [r.session_id, r.title]));
  return top
    .filter((g) => g.key !== null)
    .map((g) => {
      const r = attrs.get(g.key as string);
      return {
        sessionId: g.key as string,
        title: titles.get(g.key as string) ?? null,
        branch: r?.meta?.git_branch ?? null,
        harness: r?.meta?.harness ?? null,
        usd: g.usd,
        calls: g.calls,
        pricedCalls: g.pricedCalls,
        inputTokens: g.tokens.input,
        outputTokens: g.tokens.output,
      };
    });
}

/** Panels the wireframe specified that this version deliberately does NOT ship, surfaced on the
 * page itself so the omissions are visible rather than quietly missing. */
export const UNBUILT: ReadonlyArray<{ panel: string; needs: string }> = [
  {
    panel: 'Outcome quality — did the session actually work?',
    needs:
      'a signal the schema does not record. Stars are the only outcome-ish column and they are weak ' +
      '(you star what is interesting, not what shipped); the real signal would join git_branch to merged PRs.',
  },
];
