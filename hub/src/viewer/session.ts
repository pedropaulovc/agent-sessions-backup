import { SHARD_META_SELECT_SQL } from '../index-layout.mjs';
import { indexDbFor, isShardLayoutVerified, recordOrVerifyShardMeta, type ShardMetaRow } from '../index-shards';
import { jsonlLineLimit, readJsonlLines } from '../ingest/jsonl';
import { isWebHarness } from '../ingest/parse';
import type { NormalizedBlock, NormalizedSession, NormalizedTurn } from '../ingest/normalize';
import { parseAntigravity } from '../ingest/parsers/antigravity';
import { parseChatgptWeb } from '../ingest/parsers/chatgpt-web';
import { parseClaudeCode } from '../ingest/parsers/claude-code';
import { parseClaudeWeb } from '../ingest/parsers/claude-web';
import { parseCodex } from '../ingest/parsers/codex';
import { parseOmp } from '../ingest/parsers/omp';
import { parseConversationById } from '../ingest/parsers/export-inbox';
import { parsePromptLog } from '../ingest/parsers/history';
import {
  foldModelCostRows,
  sessionModelCostsStatement,
  subtreeCostCte,
  subtreeCostOf,
  type CostTotals,
  type ModelCacheBasis,
  type ModelCost,
  type ModelCostRow,
  type ModelTokens,
  type SubtreeCost,
  type SubtreeCostRow,
} from '../session-cost';
import { computeFirstInteractionTitle, sessionDisplayTitle, titleSkippedTurnIndices, type TitleBlock } from '../session-title';
import { turnKeyOf } from '../turn-key';
import { signExternalAssetUrl } from './assets';
import { costCoverage, costLabel, fmtInt, fmtTokens, knownCost } from './format';
import { esc, pageFoot, pageHead, q, tableScroll } from './layout';
import { buildSessionTrace, toolKey } from './trace-data';
import { renderTrace } from './trace';

/** Turns per page. Pages are turn_index buckets [(p-1)*SIZE, p*SIZE), so a block's page is floor(turn_index/SIZE)+1. */
export const TURNS_PER_PAGE = 200;

interface SessionMeta {
  session_id: string;
  harness: string;
  machine_id: string | null;
  os: string | null;
  cwd: string | null;
  repo_url: string | null;
  git_branch: string | null;
  primary_model: string | null;
  first_interaction_title: string | null;
  title: string | null;
  started_at: string | null;
  ended_at: string | null;
  parent_session_id: string | null;
  is_sidechain: number;
  turn_count: number | null;
  cost_usd: number | null;
  cost_calls: number;
  cost_priced_calls: number;
  index_state: string;
  updated_at: string | null;
}
interface SessionFile {
  store: string;
  relpath: string;
  r2_key: string;
  content_hash: string;
}

interface SessionMetaWithFile extends SessionMeta {
  file_store: string | null;
  file_relpath: string | null;
  file_r2_key: string | null;
  file_content_hash: string | null;
}

interface PageTurnRow {
  turn_index: number;
  byte_start: number | null;
  on_main_path: number;
}

interface MediaIdRow {
  id: number;
  byte_start: number;
  block_index: number;
}

type View = 'chronological' | 'effective';

const PAGE_TURNS_SQL = `WITH page_blocks AS (
   SELECT turn_index, byte_start, on_main_path FROM blocks
   WHERE session_id = ?1 AND turn_index >= ?2 AND turn_index < ?3 AND btype != 'compaction'
 ), turn_meta AS (
   SELECT turn_index, MAX(on_main_path) AS on_main_path FROM page_blocks GROUP BY turn_index
 )
 SELECT p.turn_index, p.byte_start, m.on_main_path
 FROM page_blocks p
 JOIN turn_meta m ON m.turn_index = p.turn_index
 WHERE p.byte_start IS NOT NULL
 GROUP BY p.turn_index, p.byte_start
 ORDER BY p.turn_index, p.byte_start`;

const MEDIA_IDS_BY_TURN_WINDOW_SQL = `SELECT id, byte_start, block_index FROM blocks
 WHERE session_id = ?1 AND btype IN ('image','document')
   AND byte_start >= COALESCE((SELECT MIN(byte_start) FROM blocks WHERE session_id = ?1 AND turn_index >= ?2), 0)
   AND ((SELECT MIN(byte_start) FROM blocks WHERE session_id = ?1 AND turn_index >= ?3) IS NULL
        OR byte_start < (SELECT MIN(byte_start) FROM blocks WHERE session_id = ?1 AND turn_index >= ?3))`;

const TITLE_SCAN_PAGE_SIZE = 256;

const TITLE_SCAN_SQL = `SELECT turn_index, block_index, role, btype, text
 FROM blocks
 WHERE session_id = ?1 AND on_main_path = 1
   AND role IN ('user', 'assistant') AND btype IN ('text', 'prompt') AND text IS NOT NULL
   AND (turn_index > ?2 OR (turn_index = ?2 AND block_index > ?3))
 ORDER BY turn_index, block_index
 LIMIT ${TITLE_SCAN_PAGE_SIZE}`;

/** GET /s/{id}?page=N&view=chronological|effective — streamed chat transcript, one page of turns at a time. */
export async function sessionPage(sessionId: string, url: URL, env: Env): Promise<Response> {
  const view: View = url.searchParams.get('view') === 'effective' ? 'effective' : 'chronological';
  const requestedPage = parseRequestedPage(url.searchParams.get('page'));
  const specLo = (requestedPage - 1) * TURNS_PER_PAGE;
  const specHi = requestedPage * TURNS_PER_PAGE;

  // Issue the main-DB batch and the single-shard batch in parallel (1 RTT each, instead of 12
  // sequential D1 round trips across two regions). On a cold isolate, piggyback shard_meta
  // verification onto the same shard batch for zero extra cold-start RTTs.
  const shardDb = indexDbFor(env, sessionId);
  const shardVerified = isShardLayoutVerified(env, sessionId);
  const shardBatchStmts: D1PreparedStatement[] = [
    ...(shardVerified ? [] : [shardDb.prepare(SHARD_META_SELECT_SQL)]),
    shardDb.prepare('SELECT MAX(turn_index) AS m FROM blocks WHERE session_id = ?1').bind(sessionId),
    shardDb.prepare('SELECT MIN(byte_start) AS bs FROM blocks WHERE session_id = ?1 AND turn_index >= ?2').bind(sessionId, specLo),
    shardDb.prepare('SELECT MIN(byte_start) AS bs FROM blocks WHERE session_id = ?1 AND turn_index >= ?2').bind(sessionId, specHi),
    shardDb.prepare(PAGE_TURNS_SQL).bind(sessionId, specLo, specHi),
    shardDb.prepare(TITLE_SCAN_SQL).bind(sessionId, -1, -1),
    shardDb.prepare(MEDIA_IDS_BY_TURN_WINDOW_SQL).bind(sessionId, specLo, specHi),
  ];

  const mainBatchPromise = env.DB.batch([
    env.DB.prepare(
      `SELECT s.session_id, s.harness, s.machine_id, s.os, s.cwd, s.repo_url, s.git_branch, s.primary_model,
              s.first_interaction_title, s.title, s.started_at, s.ended_at, s.updated_at,
              s.parent_session_id, s.is_sidechain, s.turn_count, s.index_state,
              s.cost_usd, s.cost_calls, s.cost_priced_calls,
              f.store AS file_store, f.relpath AS file_relpath, f.r2_key AS file_r2_key, f.content_hash AS file_content_hash
       FROM sessions s
       LEFT JOIN files f ON f.id = s.canonical_file_id
       WHERE s.session_id = ?1`,
    ).bind(sessionId),
    env.DB.prepare(
      `SELECT session_id, title FROM sessions WHERE parent_session_id = ?1 ORDER BY started_at`,
    ).bind(sessionId),
    env.DB.prepare(
      `WITH RECURSIVE ${subtreeCostCte(
        'SELECT session_id FROM sessions WHERE session_id = ?1 UNION SELECT session_id FROM sessions WHERE parent_session_id = ?1',
      )} SELECT * FROM session_subtree_cost`,
    ).bind(sessionId),
    sessionModelCostsStatement(env.DB, sessionId),
    env.DB.prepare('SELECT turn_key FROM starred_turns WHERE session_id = ?1').bind(sessionId),
  ]);

  const [mainResults, shardResults] = await Promise.all([
    mainBatchPromise,
    shardDb.batch(shardBatchStmts),
  ]);

  if (!shardVerified) {
    const metaResult = shardResults[0] as D1Result<ShardMetaRow>;
    await recordOrVerifyShardMeta(env, sessionId, metaResult.results[0]);
  }
  const shardOffset = shardVerified ? 0 : 1;

  const metaRow = (mainResults[0] as D1Result<SessionMetaWithFile>).results[0];
  if (!metaRow) return notFound();
  const meta: SessionMeta = metaRow;
  const file: SessionFile | null =
    metaRow.file_store !== null &&
    metaRow.file_relpath !== null &&
    metaRow.file_r2_key !== null &&
    metaRow.file_content_hash !== null
      ? {
          store: metaRow.file_store,
          relpath: metaRow.file_relpath,
          r2_key: metaRow.file_r2_key,
          content_hash: metaRow.file_content_hash,
        }
      : null;

  // Cache-busting token for blob URLs, including legacy block ids retained by migration, so the
  // 1-year immutable cache is keyed on the canonical file's content hash prefix.
  const blobVersion = blobVersionOf(file?.content_hash);
  const transcriptRevision = `${file?.content_hash ?? ''}:${meta.updated_at ?? ''}`;

  const children = (mainResults[1] as D1Result<{ session_id: string; title: string | null }>).results;
  const subtreeCosts = new Map<string, SubtreeCost>();
  for (const row of (mainResults[2] as D1Result<SubtreeCostRow>).results ?? []) {
    subtreeCosts.set(row.session_id, subtreeCostOf(row));
  }
  const modelCosts = foldModelCostRows((mainResults[3] as D1Result<ModelCostRow>).results ?? [], sessionId);
  const starredKeys = new Set(
    ((mainResults[4] as D1Result<{ turn_key: string }>).results ?? []).map((row) => row.turn_key),
  );

  const maxTurn = ((shardResults[shardOffset] as D1Result<{ m: number | null }>).results[0]?.m) ?? null;
  const totalPages = maxTurn === null ? 1 : Math.floor(maxTurn / TURNS_PER_PAGE) + 1;
  const page = Math.min(requestedPage, totalPages);

  let startByte: number | undefined;
  let endByte: number | undefined;
  let pageTurns: PageTurnRow[];
  let mediaRows: MediaIdRow[];
  if (page === requestedPage) {
    startByte = (shardResults[shardOffset + 1] as D1Result<{ bs: number | null }>).results[0]?.bs ?? undefined;
    endByte = (shardResults[shardOffset + 2] as D1Result<{ bs: number | null }>).results[0]?.bs ?? undefined;
    pageTurns = (shardResults[shardOffset + 3] as D1Result<PageTurnRow>).results;
    mediaRows = (shardResults[shardOffset + 5] as D1Result<MediaIdRow>).results;
  } else {
    // Caller requested a page past totalPages; re-read only the clamped page window in one batch.
    const lo = (page - 1) * TURNS_PER_PAGE;
    const hi = page * TURNS_PER_PAGE;
    const [sbRes, ebRes, ptRes, mediaRes] = await shardDb.batch([
      shardDb.prepare('SELECT MIN(byte_start) AS bs FROM blocks WHERE session_id = ?1 AND turn_index >= ?2').bind(sessionId, lo),
      shardDb.prepare('SELECT MIN(byte_start) AS bs FROM blocks WHERE session_id = ?1 AND turn_index >= ?2').bind(sessionId, hi),
      shardDb.prepare(PAGE_TURNS_SQL).bind(sessionId, lo, hi),
      shardDb.prepare(MEDIA_IDS_BY_TURN_WINDOW_SQL).bind(sessionId, lo, hi),
    ]);
    startByte = (sbRes as D1Result<{ bs: number | null }>).results[0]?.bs ?? undefined;
    endByte = (ebRes as D1Result<{ bs: number | null }>).results[0]?.bs ?? undefined;
    pageTurns = (ptRes as D1Result<PageTurnRow>).results;
    mediaRows = (mediaRes as D1Result<MediaIdRow>).results;
  }

  // Authoritative per-CONTENT-turn metadata for this page. Match it back to parsed turns by source byte
  // offset rather than ordinal position: a skipped oversized record can leave an unmatched indexed row,
  // which must not shift every later turn's anchor/main-path flag. Register the turn at every persisted block
  // offset because the first block can itself be skipped while a later block from the same turn survives.
  // The value is a queue because whole-document formats can legitimately assign several turns the same
  // synthetic source offset.
  const pageTurnsByByteStart = new Map<number, Array<{ turnIndex: number; onMainPath: boolean }>>();
  for (const row of pageTurns) {
    if (row.byte_start === null) continue;
    const queue = pageTurnsByByteStart.get(row.byte_start) ?? [];
    queue.push({ turnIndex: row.turn_index, onMainPath: row.on_main_path === 1 });
    pageTurnsByByteStart.set(row.byte_start, queue);
  }
  const initialTitleRows = (shardResults[shardOffset + 4] as D1Result<TitleBlockRow>).results;
  const titleScan = await loadTitleScan(shardDb, sessionId, initialTitleRows);
  const displayTitle = sessionDisplayTitle(
    titleScan.title || meta.first_interaction_title,
    meta.title,
    meta.session_id,
    meta.harness,
  );
  const titleSkippedTurns = titleScan.skipped;

  // Media block ids for this byte window, so <img>/<a> can point at the blob endpoint.
  const mediaIds = new Map<string, number>();
  for (const r of mediaRows) mediaIds.set(`${r.byte_start}:${r.block_index}`, r.id);

  const head =
    pageHead(displayTitle, undefined) +
    renderHeader(meta, displayTitle, children, subtreeCosts, view, url, file, env) +
    (view === 'effective'
      ? `<p class="muted small">Effective view — replaced/abandoned turns hidden. <a href="${esc(withView(url, 'chronological'))}">Show all</a></p>`
      : '') +
    renderModelCosts(
      modelCosts,
      { usd: meta.cost_usd, calls: meta.cost_calls, pricedCalls: meta.cost_priced_calls },
      subtreeCosts.get(sessionId),
    );

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(head));
      try {
        const parsed = file ? await parseRange(file, meta.harness, sessionId, startByte, endByte, env) : null;
        if (!parsed) {
          controller.enqueue(encoder.encode('<p class="warn">Raw transcript unavailable (R2 object missing).</p>'));
        } else {
          const traceTurns = parsed.turns.map((turn) => {
            const isContent = !turn.compaction && turn.blocks.length > 0;
            const byteStart = turn.blocks[0]?.byteStart ?? turn.byteStart;
            const indexed = isContent && byteStart !== undefined
              ? pageTurnsByByteStart.get(byteStart)?.shift()
              : undefined;
            // Prefer the persisted main-path flag; fall back to the parser's per-page guess only when the
            // D1 lookup has no matching row (e.g. compaction markers, which have no content block rows).
            return { turn, turnIndex: indexed?.turnIndex, onMainPath: indexed ? indexed.onMainPath : turn.onMainPath };
          });
          const toolPairs = pairToolResults(traceTurns);
          controller.enqueue(encoder.encode(renderTrace(buildSessionTrace(traceTurns, view))));
          let rendered = 0;
          for (const { turn, turnIndex, onMainPath } of traceTurns) {
            const key = turnKeyOf(turn);
            const html = await renderTurn(
              turn,
              sessionId,
              view,
              mediaIds,
              turnIndex,
              onMainPath,
              key,
              starredKeys.has(key),
              transcriptRevision,
              blobVersion,
              titleSkippedTurns,
              toolPairs,
              env,
            );
            if (html) {
              controller.enqueue(encoder.encode(html));
              rendered++;
            }
          }
          if (rendered === 0) controller.enqueue(encoder.encode('<p class="muted">No turns on this page.</p>'));
        }
      } catch (e) {
        controller.enqueue(encoder.encode(`<p class="warn">Render error: ${esc(String(e))}</p>`));
      }
      controller.enqueue(encoder.encode(renderPager(url, page, totalPages)));
      controller.enqueue(encoder.encode(pageFoot()));
      controller.close();
    },
  });

  console.log(JSON.stringify({ event: 'viewer.session', session: sessionId, page, view }));
  return new Response(stream, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

interface TitleBlockRow {
  turn_index: number;
  block_index: number;
  role: string;
  btype: string;
  text: string | null;
}

/** Find leading title-excluded turns and derive a legacy title without loading the whole transcript. */
interface TitleScan {
  title: string | null;
  skipped: ReadonlySet<number>;
}

async function loadTitleScan(
  shardDb: D1Database,
  sessionId: string,
  initialRows?: readonly TitleBlockRow[],
): Promise<TitleScan> {
  const skipped = new Set<number>();
  let lastTurn = -1;
  let lastBlock = -1;
  let pending: TitleBlock[] = [];
  let prefetched = initialRows;

  for (;;) {
    const batch = prefetched !== undefined
      ? prefetched
      : (await shardDb.prepare(TITLE_SCAN_SQL).bind(sessionId, lastTurn, lastBlock).all<TitleBlockRow>()).results;
    prefetched = undefined;

    for (const row of batch) {
      if (pending.length > 0 && pending[0]!.turnIndex !== row.turn_index) {
        const title = consumeTitleTurn(pending, skipped);
        if (title !== null) return { title, skipped };
        pending = [];
      }
      pending.push({
        turnIndex: row.turn_index,
        blockIndex: row.block_index,
        role: row.role,
        btype: row.btype,
        text: row.text,
        onMainPath: true,
      });
    }

    if (batch.length === 0) {
      return { title: consumeTitleTurn(pending, skipped), skipped };
    }

    const last = batch[batch.length - 1]!;
    lastTurn = last.turn_index;
    lastBlock = last.block_index;
    if (batch.length < TITLE_SCAN_PAGE_SIZE) {
      return { title: consumeTitleTurn(pending, skipped), skipped };
    }
  }
}

/** Return the first real title in a turn, or null while extending the leading skip run. */
function consumeTitleTurn(turn: TitleBlock[], skipped: Set<number>): string | null {
  const turnSkipped = titleSkippedTurnIndices(turn);
  if (turnSkipped.size > 0) {
    for (const turnIndex of turnSkipped) skipped.add(turnIndex);
    return null;
  }
  return computeFirstInteractionTitle(turn);
}

async function parseRange(
  file: { store: string; relpath: string; r2_key: string },
  harness: string,
  sessionId: string,
  startByte: number | undefined,
  endByte: number | undefined,
  env: Env,
): Promise<NormalizedSession | null> {
  // Single-document formats (web conversations, export archives) can't be byte-range read — a
  // slice of one JSON object doesn't parse. Read the whole object and window by turn offset
  // instead (offsets are monotonic with turn_index, so the same [startByte, endByte) still
  // selects exactly this page's turns). Conversation-sized files make the full reparse cheap.
  if (file.store === 'export-inbox') {
    const obj = await env.RAW.get(file.r2_key);
    if (!obj) return null;
    // Extract + parse ONLY this conversation, not the whole archive: parseExportArchive() would
    // inflate and parse every conversation in the ZIP (potentially hundreds) on every page view. The
    // shared parseConversationById reuses the same conversations.json-only inflation as /raw and
    // parses the conversation from the identical JSON.stringify(conv) ingest used, so the stored
    // per-conversation byte offsets still line up with windowTurns.
    const full = parseConversationById(new Uint8Array(await obj.arrayBuffer()), sessionId);
    return full ? windowTurns(full, startByte, endByte) : null;
  }
  if (harness === 'omp') {
    // OMP is JSONL, but it cannot be parsed from a page-sized slice: parseOmp needs the title slot,
    // session header, complete parent map, and final leaf to classify the active branch. Read the
    // complete object, then windowTurns limits the rendered output to this page.
    const obj = await env.RAW.get(file.r2_key);
    if (!obj) return null;
    const full = await parseOmp(readJsonlLines(obj.body), sessionId);
    return windowTurns(full, startByte, endByte);
  }
  if (isWebHarness(harness)) {
    const obj = await env.RAW.get(file.r2_key);
    if (!obj) return null;
    const text = await obj.text();
    const full = harness === 'chatgpt-web' ? parseChatgptWeb(text, sessionId) : parseClaudeWeb(text, sessionId);
    return windowTurns(full, startByte, endByte);
  }

  const range =
    startByte === undefined
      ? undefined
      : endByte !== undefined
        ? { offset: startByte, length: Math.max(0, endByte - startByte) }
        : { offset: startByte };
  const obj = range ? await env.RAW.get(file.r2_key, { range }) : await env.RAW.get(file.r2_key);
  if (!obj) return null;
  const lines = readJsonlLines(obj.body, startByte ?? 0, jsonlLineLimit(harness));
  if (harness === 'codex') return parseCodex(lines, sessionId, 'render');
  if (harness === 'prompt-log') return parsePromptLog(lines, sessionId);
  if (harness === 'agy' || harness === 'antigravity') return parseAntigravity(lines, sessionId, harness);
  return parseClaudeCode(lines, sessionId);
}

/**
 * Restrict a whole-document parse to the turns of one page. Turn byte offsets are monotonic with
 * turn_index, and [startByte, endByte) came from the same D1 blocks (firstByteFrom), so filtering
 * by the first block's byte offset reproduces exactly the JSONL byte-window contract: the page's
 * content turns, in order, for the render loop to zip against its authoritative D1 rows.
 */
function windowTurns(s: NormalizedSession, startByte: number | undefined, endByte: number | undefined): NormalizedSession {
  if (startByte === undefined) return s;
  s.turns = s.turns.filter((t) => {
    const bs = t.blocks[0]?.byteStart ?? t.byteStart ?? 0;
    return bs >= startByte && (endByte === undefined || bs < endByte);
  });
  return s;
}

async function renderTurn(
  turn: NormalizedTurn,
  sessionId: string,
  view: View,
  mediaIds: Map<string, number>,
  turnIndex: number | undefined,
  onMainPath: boolean,
  turnKey: string,
  starred: boolean,
  transcriptRevision: string,
  blobVersion: string,
  titleSkippedTurns: ReadonlySet<number>,
  toolPairs: ToolPairs,
  env: Env,
): Promise<string> {
  if (turn.compaction) {
    return `<div class="divider">── context compacted ──</div>`;
  }
  if (view === 'effective' && !onMainPath) return '';
  if (turn.blocks.length === 0) return '';
  const collapseByDefault =
    (turnIndex !== undefined && titleSkippedTurns.has(turnIndex)) || turn.role === 'system' || turn.role === 'developer';
  const rewound = view === 'chronological' && !onMainPath;
  const cls = `turn ${esc(turn.role)}${rewound ? ' rewound' : ''}${starred ? ' starred' : ''}`;
  const anchor = turnIndex === undefined ? '' : ` id="t${turnIndex}"`;
  const model = turn.model ? `<span class="chip">${esc(turn.model)}</span>` : '';
  const ts = turn.ts ? `<span class="muted small">${esc(turn.ts)}</span>` : '';
  const star = turnIndex === undefined
    ? ''
    : `<form class="turn-star" method="post" action="/s/${q(sessionId)}/turns/${turnIndex}/${starred ? 'unstar' : 'star'}?view=${view}">` +
      `<input type="hidden" name="turn_key" value="${esc(turnKey)}">` +
      `<input type="hidden" name="transcript_revision" value="${esc(transcriptRevision)}">` +
      `<button type="submit" aria-label="${starred ? 'Unstar' : 'Star'} turn" aria-pressed="${starred}" title="${starred ? 'Unstar' : 'Star'} turn">` +
      `${starred ? '&#9733;' : '&#9734;'}</button></form>`;
  const headContent = `<span class="role">${esc(turn.role)}</span>${model}${ts}`;
  const head = `<div class="turnhead">${headContent}${star}</div>`;
  const bodyParts: string[] = [];
  for (let bi = 0; bi < turn.blocks.length; bi++) {
    bodyParts.push(await renderBlock(turn.blocks[bi]!, bi, sessionId, mediaIds, blobVersion, toolPairs, env));
  }
  const body = bodyParts.join('');
  if (!body) return '';
  if (collapseByDefault) {
    return `<div${anchor} class="${cls} collapsed"><details class="turn-content">` +
      `<summary class="turnhead">${headContent}</summary><div class="body">${body}</div></details>${star}</div>`;
  }
  return `<article${anchor} class="${cls}">${head}<div class="body">${body}</div></article>`;
}

async function renderBlock(
  b: NormalizedBlock,
  bi: number,
  sessionId: string,
  mediaIds: Map<string, number>,
  blobVersion: string,
  toolPairs: ToolPairs,
  env: Env,
  mode: BlockRenderMode = 'normal',
): Promise<string> {
  const trunc = b.truncated ? `<div class="truncnote">… truncated for indexing</div>` : '';
  switch (b.type) {
    case 'text':
    case 'prompt':
      return `<div class="blocktext">${esc(b.text ?? '')}</div>${trunc}`;
    case 'thinking':
      return `<details class="block"><summary>💭 thinking</summary><pre>${esc(b.text ?? '')}</pre></details>`;
    case 'tool_use': {
      const name = b.toolName ?? 'tool';
      const input = prettyToolInput(b.text ?? '', name);
      const result = toolPairs.byCall.get(b);
      if (!result) {
        return `<details class="block"><summary>🔧 ${esc(toolSummary(name, input))}</summary><pre>${esc(input)}</pre></details>${trunc}`;
      }
      const resultText = result.text ?? '';
      const errCls = result.isError ? ' error' : '';
      const icon = result.isError ? '⚠️' : '↩';
      const renderedAssets: string[] = [];
      for (const asset of toolPairs.imagesByResult.get(result) ?? []) {
        renderedAssets.push(await renderBlock(asset, toolPairs.imageIndices.get(asset) ?? 0, sessionId, mediaIds, blobVersion, toolPairs, env, 'paired'));
      }
      return `<details class="block tool-pair${errCls}"><summary>🔧 ${esc(toolSummary(name, input, resultText))}</summary>` +
        `<div class="tool-part"><span class="muted small">call</span><pre>${esc(input)}</pre></div>` +
        `<div class="tool-part"><span class="muted small">${icon} result</span><pre>${esc(resultText)}</pre>${result.truncated ? '<div class="truncnote">… truncated for indexing</div>' : ''}${renderedAssets.join('')}</div>` +
        `</details>${trunc}`;
    }
    case 'tool_result': {
      if (toolPairs.results.has(b)) return '';
      const errCls = b.isError ? ' error' : '';
      const icon = b.isError ? '⚠️' : '↩';
      const text = b.text ?? '';
      return `<details class="block${errCls}"><summary>${icon} ${esc(toolResultSummary(text))}</summary><pre>${esc(text)}</pre></details>${trunc}`;
    }
    case 'image': {
      if (mode === 'normal' && toolPairs.pairedImages.has(b)) return '';
      if (b.externalAsset) {
        const src = await signExternalAssetUrl(sessionId, b.externalAsset, env);
        if (!src) return `<div class="muted small">[image unavailable]</div>`;
        return `<img class="media" loading="lazy" src="${esc(src)}" alt="image">`;
      }
      const id = mediaIds.get(`${b.byteStart}:${bi}`);
      if (id === undefined) return `<div class="muted small">[image${b.mediaType ? ` ${esc(b.mediaType)}` : ''} unavailable]</div>`;
      return `<img class="media" loading="lazy" src="${blobUrl(sessionId, id, blobVersion)}" alt="image">`;
    }
    case 'document': {
      const id = mediaIds.get(`${b.byteStart}:${bi}`);
      const label = `document${b.mediaType ? ` (${esc(b.mediaType)})` : ''}`;
      if (id === undefined) return `<div class="muted small">[${label} unavailable]</div>`;
      return `<div><a href="${blobUrl(sessionId, id, blobVersion)}">📄 ${label}</a></div>`;
    }
    default:
      return '';
  }
}

type BlockRenderMode = 'normal' | 'paired';

interface ToolPairs {
  byCall: Map<NormalizedBlock, NormalizedBlock>;
  results: Set<NormalizedBlock>;
  imagesByResult: Map<NormalizedBlock, NormalizedBlock[]>;
  pairedImages: Set<NormalizedBlock>;
  imageIndices: Map<NormalizedBlock, number>;
}

function pairToolResults(turns: ReadonlyArray<{ turn: NormalizedTurn; onMainPath: boolean }>): ToolPairs {
  const calls = new Map<string, NormalizedBlock | null>();
  const results: Array<{ block: NormalizedBlock; key: string }> = [];
  const resultImages = new Map<NormalizedBlock, NormalizedBlock[]>();
  const imageIndices = new Map<NormalizedBlock, number>();
  for (const { turn, onMainPath } of turns) {
    let lastResult: NormalizedBlock | undefined;
    for (let blockIndex = 0; blockIndex < turn.blocks.length; blockIndex++) {
      const block = turn.blocks[blockIndex]!;
      const key = toolKey(block, onMainPath ? 'main' : 'branch');
      if (block.type === 'tool_use' && key) calls.set(key, calls.has(key) ? null : block);
      if (block.type === 'tool_result') {
        if (key) results.push({ block, key });
        lastResult = block;
      } else if (block.type === 'image' && lastResult) {
        const images = resultImages.get(lastResult) ?? [];
        images.push(block);
        resultImages.set(lastResult, images);
        imageIndices.set(block, blockIndex);
      } else if (block.type !== 'image') {
        lastResult = undefined;
      }
    }
  }
  const byCall = new Map<NormalizedBlock, NormalizedBlock>();
  const pairedResults = new Set<NormalizedBlock>();
  for (const { block: result, key } of results) {
    const call = calls.get(key);
    if (!call || byCall.has(call)) continue;
    byCall.set(call, result);
    pairedResults.add(result);
  }
  const pairedImages = new Set<NormalizedBlock>();
  for (const result of pairedResults) {
    for (const image of resultImages.get(result) ?? []) pairedImages.add(image);
  }
  return { byCall, results: pairedResults, imagesByResult: resultImages, pairedImages, imageIndices };
}

function r2DashboardBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function r2ObjectUrl(r2Key: string, baseUrl: string): string {
  const prefix = r2Key.slice(0, r2Key.lastIndexOf('/') + 1);
  const object = encodeURIComponent(encodeURIComponent(r2Key));
  const query = new URLSearchParams({ prefix });
  return `${r2DashboardBase(baseUrl)}/objects/${object}/details?${query}`;
}

function r2SearchUrl(prefix: string, baseUrl: string): string {
  const query = new URLSearchParams({ prefix });
  return `${r2DashboardBase(baseUrl)}?${query}`;
}

function r2SessionUrl(harness: string, r2Key: string, baseUrl: string): string {
  if (harness !== 'claude-code') return r2ObjectUrl(r2Key, baseUrl);
  const slash = r2Key.lastIndexOf('/');
  const dot = r2Key.lastIndexOf('.');
  const prefix = dot > slash ? r2Key.slice(0, dot) : r2Key;
  return r2SearchUrl(prefix, baseUrl);
}

function renderHeader(
  meta: SessionMeta,
  displayTitle: string,
  children: Array<{ session_id: string; title: string | null }>,
  subtreeCosts: Map<string, SubtreeCost>,
  view: View,
  url: URL,
  file: SessionFile | null,
  env: Env,
): string {
  const banners: string[] = [];
  if (meta.parent_session_id) {
    banners.push(
      `<div class="banner">↳ Subagent session — <a href="/s/${q(meta.parent_session_id)}">open parent</a></div>`,
    );
  }
  if (children.length) {
    // Each child carries its OWN subagent-inclusive cost, which is what makes the header's rolled-up
    // figure checkable: the parent's total is its own spend plus exactly these chips.
    const links = children
      .map((c) => {
        const link = `<a href="/s/${q(c.session_id)}">${esc(c.title || c.session_id)}</a>`;
        const cost = subtreeCosts.get(c.session_id);
        if (!cost) return link;
        const label = costLabel(cost);
        if (label.state === 'none') return link;
        return (
          `${link} <span class="chip" title="${costCoverage(cost.pricedCalls, cost.calls)} · ` +
          `${subagentCount(cost.subagentSessions)}">${label.state === 'unknown' ? 'unknown' : label.text}</span>`
        );
      })
      .join(' · ');
    banners.push(`<div class="banner">Subagents (${children.length}): ${links}</div>`);
  }
  if (meta.index_state === 'parsing' || meta.index_state === 'error') {
    banners.push(`<div class="warn">Index state: ${esc(meta.index_state)} — content may be incomplete.</div>`);
  }

  const kv: string[] = [`<span class="badge">${esc(meta.harness)}</span>`];
  if (meta.primary_model) kv.push(`<span class="chip">${esc(meta.primary_model)}</span>`);
  if (meta.machine_id) kv.push(`<span class="chip">${esc(meta.machine_id)}</span>`);
  if (meta.cwd) kv.push(`<span class="muted small">${esc(meta.cwd)}</span>`);
  if (meta.repo_url) kv.push(`<span class="muted small">${esc(meta.repo_url)}${meta.git_branch ? ` @ ${esc(meta.git_branch)}` : ''}</span>`);
  if (meta.started_at) kv.push(`<span class="muted small">${esc(meta.started_at)}</span>`);

  // Cost, not tokens: what a session cost is the question the archive is actually asked, and the
  // token counters this line used to show are now in the per-model table below, split by class
  // instead of pre-summed across incompatible cache conventions.
  const own = subtreeCosts.get(meta.session_id);
  const ownLabel = own ? costLabel(own) : { state: 'none' as const };
  const cost = own && ownLabel.state !== 'none'
    ? `<span class="muted small" title="${costCoverage(own.pricedCalls, own.calls)} · ${subagentCount(own.subagentSessions)}">` +
      `cost: ${ownLabel.state === 'unknown' ? 'unknown' : ownLabel.text}` +
      `${own.subagentSessions > 0 ? ` · incl. ${subagentCount(own.subagentSessions)}` : ''}</span>`
    : '';

  const viewToggle =
    view === 'chronological'
      ? `<a href="${esc(withView(url, 'effective'))}">effective view</a>`
      : `<a href="${esc(withView(url, 'chronological'))}">chronological view</a>`;
  const filesLink = file
    ? `<a href="${esc(r2SessionUrl(meta.harness, file.r2_key, env.R2_DASHBOARD_BASE_URL))}" target="_blank" rel="noopener noreferrer">Session files in R2</a>`
    : '';
  const exportLink = `<a href="/s/${q(meta.session_id)}/export.zip" download>Export zip</a>`;
  // Joined rather than concatenated: a session with no usage records contributes no cost item, and
  // a hard-coded separator would leave the line starting with a stray bullet.
  const actions = [cost, viewToggle, filesLink, exportLink].filter((part) => part !== '');

  return (
    banners.join('') +
    `<div class="sesshead"><h2 style="margin:0">${esc(displayTitle)}</h2>` +
    `<div class="kv">${kv.join('')}</div>` +
    `<div class="kv">${actions.join(' · ')}</div></div>`
  );
}

function subagentCount(n: number): string {
  return `${fmtInt(n)} subagent${n === 1 ? '' : 's'}`;
}

/** What a cached share is a share OF, per accounting convention.
 *
 * The same two counters imply different prompt totals under the two conventions, so the number is
 * meaningless without this note; wording follows `ModelCacheBasis` in src/session-cost.ts, and
 * the convention itself is a property of the transcript source rather than of the provider (see
 * src/cache-basis.ts). Each note names the DENOMINATOR outright, because that is the only thing a
 * reader cannot recover from the columns next to it. */
const CACHE_BASIS_NOTE: Record<ModelCacheBasis, string> = {
  subset:
    'Subset accounting (Codex transcripts): cached tokens are reported as PART OF input_tokens, so this is cache read ÷ input, with each call’s read clamped to the input it is part of.',
  disjoint:
    'Disjoint accounting (OMP and Claude Code transcripts): cache reads are reported IN ADDITION TO input_tokens, and so are cache writes, so this is cache read ÷ (input + cache read + cache write 5m + cache write 1h). A written token is a prompt token that MISSED, which is why a session that rebuilt part of its cache reads as 99.7% rather than 100%.',
  mixed:
    'Mixed accounting: this model was recorded by sources that count cache reads differently — a disjoint OMP or Claude Code transcript and a subset Codex one — so each source’s calls were divided under its own convention and the two halves summed. The share is exact; there is no single prompt total to name. Calls with no recorded convention are excluded from both halves.',
  unknown:
    'No cache-accounting convention recorded for these calls: the transcript source is unrecognised, so whether the cache reads sit inside input_tokens or alongside it is unknown — and the two answers differ by roughly the cache ratio itself. Left uncomputed rather than guessed, for the same reason such a call is left unpriced.',
};

/** Per-model cost and tokens for this session AND its subagents, collapsed like the activity trace
 * above it.
 *
 * Subtree-wide because the header figure is: a parent whose subagents ran a different model counted
 * their dollars in the header and then said nothing about them here, which reads as a missing model
 * rather than as a scope difference. The footer keeps the scopes apart — this session's own stored
 * subtotal, then the rolled-up one — and both dollar figures come from the stored `sessions`
 * columns rather than from summing the rows above: they agree, and reading the stored column is
 * what makes a disagreement visible instead of invisible.
 *
 * Input and cache read stay in separate columns and are never added up: under subset accounting the
 * cached tokens are already inside input, so a "total tokens" column would double-count them for
 * half the models on the page and not the other half. The 5m and 1h cache writes ARE summed — those
 * two are disjoint from each other by construction — with the split kept in the cell's title. */
function renderModelCosts(models: readonly ModelCost[], own: CostTotals, subtree: SubtreeCost | undefined): string {
  if (!models.length) return '';
  const subagents = subtree?.subagentSessions ?? 0;
  const ownSums = zeroTokenSums();
  const allSums = zeroTokenSums();
  const rows = models
    .map((m) => {
      const cacheWrite = m.tokens.cacheWrite5m + m.tokens.cacheWrite1h;
      addTokenSums(allSums, m.tokens);
      if (m.own) addTokenSums(ownSums, m.own.tokens);
      return (
        `<tr><th scope="row" class="session-cost-model">${esc(m.model)}` +
        `<span class="session-cost-sub">${costCoverage(m.pricedCalls, m.calls)}${modelScope(m, subagents)}</span></th>` +
        `<td class="num">${fmtInt(m.calls)}</td>` +
        `<td class="num">${knownCost(m.usd, m.pricedCalls, m.calls)}</td>` +
        tokenCell(m.tokens.input) +
        tokenCell(m.tokens.output) +
        tokenCell(m.tokens.reasoning) +
        tokenCell(m.tokens.cacheRead) +
        `<td class="num" title="${fmtInt(m.tokens.cacheWrite5m)} 5m + ${fmtInt(m.tokens.cacheWrite1h)} 1h">${fmtTokens(cacheWrite)}</td>` +
        `<td class="num" title="${CACHE_BASIS_NOTE[m.basis]}">` +
        `${m.cacheHitRate === null ? '—' : fmtCacheHitRate(m.cacheHitRate)}</td></tr>`
      );
    })
    .join('');
  const footer =
    costFooterRow('This session only', `excludes subagents · ${costCoverage(own.pricedCalls, own.calls)}`, own, ownSums) +
    (subtree && subagents > 0
      ? costFooterRow(`Including ${subagentCount(subagents)}`, costCoverage(subtree.pricedCalls, subtree.calls), subtree, allSums)
      : '');
  const total = subtree && subagents > 0 ? subtree : own;
  return (
    `<details class="session-cost"><summary><strong>Cost by model</strong> ` +
    `<span class="session-cost-summary">${fmtInt(models.length)} model${models.length === 1 ? '' : 's'} · ` +
    `${knownCost(total.usd, total.pricedCalls, total.calls)} ` +
    `${subagents > 0 ? `incl. ${subagentCount(subagents)}` : 'this session'}</span></summary>` +
    `<div class="session-cost-body"><p class="session-cost-note">This session and every subagent session below it, ` +
    `every page. Input and cache read are separate counters and are deliberately not summed — under subset accounting ` +
    `the cached tokens are already inside input. Cache write is 5m + 1h. The footer separates this session's own spend ` +
    `from the rolled-up total.</p>` +
    tableScroll(
      'Cost by model',
      `<table class="chart"><thead><tr><th>Model / coverage</th><th class="num">Calls</th><th class="num">Cost</th>` +
        `<th class="num">Input</th><th class="num">Output</th><th class="num">Reasoning</th>` +
        `<th class="num">Cache read</th><th class="num">Cache write</th><th class="num">Cache hit rate</th></tr></thead>` +
        `<tbody>${rows}</tbody><tfoot>${footer}</tfoot></table>`,
    ) +
    `</div></details>`
  );
}

/** A cached share, FLOORED to a tenth of a percent.
 *
 * Rounding printed `100.0%` for 99.99%, which is the one value on this row a reader checks against
 * intuition: a session that rebuilt megabytes of cache read as having missed nothing. Only a share
 * where every prompt token was a cache hit reaches 100.0% now. */
function fmtCacheHitRate(rate: number): string {
  return `${(Math.floor(rate * 1000) / 10).toFixed(1)}%`;
}

/** Which sessions a row's numbers came from, stated only when the answer is not "this one alone".
 *
 * A model the rendered session never called itself is the case this panel used to drop entirely,
 * so it says so outright instead of leaving a reader to infer scope from a call count. */
function modelScope(m: ModelCost, subagents: number): string {
  if (!m.own) return ` · ${subagentCount(m.sessions)} only`;
  if (m.sessions > 1) return ` · this session + ${subagentCount(m.sessions - 1)}`;
  return subagents > 0 ? ' · this session only' : '';
}

/** Column sums for one footer scope. Cache write is the 5m + 1h total the rows already show. */
interface TokenSums {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

function zeroTokenSums(): TokenSums {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokenSums(into: TokenSums, tokens: ModelTokens): void {
  into.input += tokens.input;
  into.output += tokens.output;
  into.reasoning += tokens.reasoning;
  into.cacheRead += tokens.cacheRead;
  into.cacheWrite += tokens.cacheWrite5m + tokens.cacheWrite1h;
}

function costFooterRow(label: string, sub: string, cost: CostTotals, sums: TokenSums): string {
  return (
    `<tr><th scope="row" class="session-cost-model">${label}<span class="session-cost-sub">${sub}</span></th>` +
    `<td class="num">${fmtInt(cost.calls)}</td>` +
    `<td class="num">${knownCost(cost.usd, cost.pricedCalls, cost.calls)}</td>` +
    tokenCell(sums.input) +
    tokenCell(sums.output) +
    tokenCell(sums.reasoning) +
    tokenCell(sums.cacheRead) +
    tokenCell(sums.cacheWrite) +
    `<td class="num" title="A cached share spanning models would average models billed under different cache-accounting conventions, which is why it is per model only.">—</td></tr>`
  );
}

/** Compact in the cell, exact in the title: a token count is scanned far more often than it is read. */
function tokenCell(n: number): string {
  return `<td class="num" title="${fmtInt(n)}">${fmtTokens(n)}</td>`;
}

function renderPager(url: URL, page: number, totalPages: number): string {
  if (totalPages <= 1) return '';
  const link = (p: number, label: string) => {
    const u = new URL(url);
    u.searchParams.set('page', String(p));
    return `<a href="${esc(u.pathname + u.search)}">${label}</a>`;
  };
  const prev = page > 1 ? link(page - 1, '← Prev') : `<span class="muted">← Prev</span>`;
  const next = page < totalPages ? link(page + 1, 'Next →') : `<span class="muted">Next →</span>`;
  return `<div class="pager">${prev}<span class="muted small">page ${page} / ${totalPages}</span>${next}</div>`;
}

function withView(url: URL, view: View): string {
  const u = new URL(url);
  u.searchParams.set('view', view);
  u.searchParams.delete('page');
  return u.pathname + u.search;
}

const MAX_SAFE_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / TURNS_PER_PAGE);

function parseRequestedPage(raw: string | null): number {
  const n = Number(raw ?? 1);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), MAX_SAFE_PAGE);
}

function prettyToolInput(text: string, name: string): string {
  const rest = text.startsWith(name) ? text.slice(name.length).trim() : text;
  try {
    return JSON.stringify(JSON.parse(rest), null, 2);
  } catch {
    return rest || text;
  }
}

function toolSummary(name: string, input: string, result?: string): string {
  const details = [firstJsonProperty(input), result === undefined ? undefined : firstJsonProperty(result)].filter(
    (v): v is string => v !== undefined,
  );
  return details.length ? `${name} · ${details.join(' → ')}` : name;
}

function toolResultSummary(text: string): string {
  const detail = firstJsonProperty(text);
  return detail ? `tool result · ${detail}` : 'tool result';
}

/** The leading JSON field is normally the concise identifier (path, command, query) people need at a glance. */
function firstJsonProperty(text: string): string | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return undefined;
    const first = Object.entries(value)[0];
    if (!first) return undefined;
    const [key, raw] = first;
    const rendered = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const compact = (rendered ?? '').replace(/\s+/g, ' ').trim();
    if (!compact) return key;
    return `${key}: ${compact.slice(0, 120)}${compact.length > 120 ? '…' : ''}`;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Cache-busting version token for blob URLs: first 12 hex of the canonical file's content hash.
 * Only a real sha-256 qualifies — reindex stores the literal 'unknown' for checksum-less R2 objects,
 * which must NOT mint a stable token (it would pin different bytes to one immutable-cached URL). An empty
 * token leaves the blob response revalidatable (no-cache) so later reindexes always refetch.
 */
export function blobVersionOf(contentHash: string | null | undefined): string {
  return contentHash && /^[0-9a-f]{64}$/i.test(contentHash) ? contentHash.slice(0, 12) : '';
}

function blobUrl(sessionId: string, blockId: number, version: string): string {
  const base = `/s/${q(sessionId)}/blob/${blockId}`;
  return version ? `${base}?v=${version}` : base;
}

function notFound(): Response {
  return new Response('<!doctype html><meta charset=utf-8><p>Session not found.</p>', {
    status: 404,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}
