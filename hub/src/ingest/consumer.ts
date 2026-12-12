import { cacheBasisForHarness, type CacheBasis } from '../cache-basis';
import { detect } from './detect';
import type { NormalizedSession } from './normalize';
import { SINGLE_SESSION_HARNESSES, parseObject } from './parse';
import { workspaceUriToPath } from './parsers/antigravity';
import { parseExportArchive } from './parsers/export-inbox';
import { isFreshReservation, markPendingAndEnqueue, reservationCutoffIso } from '../queue';
import { priceUsage, PRICING_WRITE_BATCH } from '../pricing-pass';
import { deriveProjectName } from '../project-name';
import { refreshSessionCostStatement } from '../session-cost';
import { computeFirstInteractionTitle, type TitleBlock } from '../session-title';
import { turnFallbackKeyOf, turnKeyOf } from '../turn-key';
import { assertShardLayoutFor, claimIndexWrite, indexDbs, indexWriteFence, IndexWriteSupersededError, reserveBlockIds } from '../index-shards';
import { sessionCatalogSyncSubrequests, syncSessionCatalog } from '../session-catalog';

interface FileRow {
  id: number;
  machine_id: string;
  store: string;
  relpath: string;
  r2_key: string;
  size: number;
  mtime: string | null;
  harness: string | null;
  session_id: string | null;
  content_hash: string;
  parse_state: string;
  reserved_at: string | null;
  reserved_by: number | null;
  reservation_generation: number;
}

interface ExportFileRow extends FileRow {
  /** Generations this delivery observed or wrote; rollback must not reset a newer writer. */
  readyGenerations: Map<string, string | null>;
}

type WrittenSessions = Map<string, string>;

interface ParseAttempt {
  written: WrittenSessions;
  /** Shared invocation scope, populated only by usage inserts/upserts that actually changed rows. */
  pricingSessions: Set<string>;
  sourceHash?: string;
}

/** The main generation and the exact source revision must both still belong to this writer. */
function mainWriteGuard(sessionParam: number, generationParam: number, fileParam: number, hashParam: number): string {
  return `EXISTS (SELECT 1 FROM session_rollup_state
    WHERE session_id = ?${sessionParam} AND generation = ?${generationParam})
    AND EXISTS (SELECT 1 FROM files WHERE id = ?${fileParam} AND content_hash = ?${hashParam})`;
}

/** Committed data remains valid when catalog propagation fails. The durable outbox and queue
 * reconcile it; search fails closed meanwhile instead of reparsing a good transcript. */
async function syncCommittedCatalog(env: Env, sessionIds: readonly string[], maxSubrequests = 64): Promise<number> {
  if (sessionIds.length === 0) return 0;
  let spent: number;
  let pending: boolean;
  try {
    const synced = await syncSessionCatalog(env, sessionIds, { maxSubrequests });
    spent = synced.subrequests;
    pending = synced.state === 'pending';
  } catch (error) {
    console.error(JSON.stringify({ event: 'hub.index_catalog.sync_failed', error: String(error) }));
    // Partial propagation has unknown spend. Defer the rest of this invocation, never rewrite
    // successfully committed transcript data just because its catalog propagation failed.
    spent = Math.max(INVOCATION_SUBREQUEST_BUDGET, EXPORT_QUERY_BUDGET);
    pending = true;
  }
  if (pending) {
    try {
      await env.ROLLUP_QUEUE.send({ kind: 'index-catalog' });
    } catch (queueError) {
      console.error(JSON.stringify({ event: 'hub.index_catalog.enqueue_failed', error: String(queueError) }));
    }
  }
  return spent;
}

/** Thrown by an export parse to signal a RETRYABLE (transient) failure: any throw out of an export parse
 * is a D1/queue outage, never a content error (bad ZIP / shape drift take the failExportFile+return path,
 * never throw). The file must NOT be marked 'error' — archive rows have session_id NULL, so the generic
 * catch can't reconcile their sessions, and an 'error' export with stale 'ready' rows is terminal (files/
 * check only re-enqueues NON-terminal rows). Every site that raises this first forces the file back to
 * 'pending' (hash-guarded); the consumer catch recognizes the sentinel and just retries the same message.
 * A send-late continuation is the exception: its owner is already correctly 'parsed', so a transient fan-out
 * read raises this sentinel without changing owner state and retries only that continuation. An owner-tagged
 * reservation delivery that cannot re-enqueue behind its still-running owner is the other exception: it stays
 * reserved and retries the exact capability instead of falling into the generic file-error path. */
class ExportRetry extends Error {}

/** Cloudflare D1 raises these on TRANSIENT infrastructure blips — a colo/Durable Object reset, a dropped
 * connection to the backing storage — where the write never landed and re-running the identical parse
 * succeeds. The standard (non-export) parse path treats them as RETRYABLE instead of flipping the file to a
 * terminal 'error' it can only leave via a re-upload/reindex: parseOne is idempotent under the queue's
 * max_concurrency:1 (writeSession is a full delete+reinsert per session_id; markParsed is hash-guarded), so
 * msg.retry() re-parses the exact message cleanly, and a file that never reaches markParsed simply stays
 * 'pending' for files/check to re-enqueue. The export path already gets this for free — every throw out of
 * runExportParse becomes an ExportRetry. Match by message substring because D1 surfaces no structured error
 * code; keep the list to KNOWN-transient strings ONLY, so genuine terminal failures (schema drift like
 * `no column named …`, malformed content) still fall through to the parse.error log + 'error' flip and page. */
const TRANSIENT_D1_ERROR_SUBSTRINGS = [
  'Network connection lost',
  'storage caused object to be reset',
  'reset because its code was updated',
  'Cannot resolve Durable Object',
  'D1 DB is overloaded',
];
function isTransientD1Error(e: unknown): boolean {
  // Qualify by the D1_ERROR origin BEFORE the phrase match: these phrases are only transient when D1
  // itself raised them. The origin check is a PREFIX on the error MESSAGE (D1 throws Errors whose message
  // is `D1_ERROR: <detail>`), not "contains D1_ERROR anywhere" — otherwise a non-D1 throw whose
  // user-controlled text merely embeds the token (e.g. r2_object_missing on a key with a dir named
  // `D1_ERROR/Network connection lost`) would be misclassified as transient and retried instead of taking
  // the terminal parse.error path that errors the file + kicks recovery. A non-Error throw fails the guard
  // too — the safe direction (treat as terminal / page), never silently retry.
  if (!(e instanceof Error) || !e.message.startsWith('D1_ERROR')) return false;
  return TRANSIENT_D1_ERROR_SUBSTRINGS.some((sub) => e.message.includes(sub));
}

export async function consumeParseBatch(batch: Pick<MessageBatch<ParseMessage>, 'messages'>, env: Env): Promise<void> {
  indexDbs(env);
  // worker.queue never enters this function after debug work in the same invocation: mixed
  // deliveries are freshly re-enqueued there, so this budget starts at zero only for parse-only work.
  // The ~1000-per-invocation D1 cap is shared across the WHOLE batch (wrangler max_batch_size:5), so we
  // run a single INVOCATION-LEVEL budget across every message — export AND normal transcript — not just a
  // one-export-slice guard: an export slice plus a few chatty normal writes could otherwise still breach
  // the cap. Each parseOne reports the work it did; we accumulate it, and once the invocation crosses
  // INVOCATION_SUBREQUEST_BUDGET we DEFER every remaining message (ack + re-enqueue a fresh copy) rather
  // than run it here. Exports RESERVE their worst-case budget up front (on ATTEMPT, before parseOne), so a
  // slice that throws after doing work still can't free the invocation for a second heavy op — this
  // subsumes the round-2 one-export-slice-per-invocation rule. Deferral is NOT a failure: a fresh
  // re-enqueue resets the delivery-attempt budget (retry() would burn max_retries:3 and could DLQ a
  // message that never failed); if the re-send throws we fall back to retry() so nothing is lost. Progress
  // is guaranteed — each invocation runs at least the first message.
  let invocationSpent = 0;
  let deferRest = false;
  const pricingSessions = new Set<string>();
  for (const msg of batch.messages) {
    if (deferRest) {
      await deferMessage(msg, env);
      continue;
    }
    const isExport = isExportArchiveKey(msg.body.r2_key);
    if (isExport) {
      // Reserve the export's worst-case budget on ATTEMPT. If that reservation would overflow the
      // invocation AND at least one message already did work this invocation (invocationSpent > 0), DEFER
      // the current export too — running its slice after prior D1 work could breach the ~1000-subrequest
      // cap. The invocationSpent > 0 guard is mandatory: an export whose reservation alone crosses the cap
      // must still run when it's the first to act this invocation, or it would defer forever (livelock).
      if (invocationSpent > 0 && invocationSpent + EXPORT_QUERY_BUDGET >= INVOCATION_SUBREQUEST_BUDGET) {
        await deferMessage(msg, env);
        deferRest = true;
        continue;
      }
      invocationSpent += EXPORT_QUERY_BUDGET; // reserve worst-case on ATTEMPT, before any work
      if (invocationSpent >= INVOCATION_SUBREQUEST_BUDGET) deferRest = true;
    } else {
      // Same reserve-on-attempt for a NORMAL transcript (Codex round 8): the invocation budget used to be
      // charged only AFTER parseOne returned, so a chatty transcript could enter the write path with almost
      // no headroom and issue hundreds of D1 batches past the cap the guard exists to enforce. Reserve
      // NORMAL_RESERVE up front; if that would cross the cap AND work already ran this invocation, DEFER.
      // The invocationSpent > 0 guard is the same first-message livelock exception exports use — the
      // first/sole message of an invocation must always run, or a single reservation over the cap would
      // defer it forever. The reservation is reconciled to the actual cost on return below.
      if (invocationSpent > 0 && invocationSpent + NORMAL_RESERVE >= INVOCATION_SUBREQUEST_BUDGET) {
        await deferMessage(msg, env);
        deferRest = true;
        continue;
      }
      invocationSpent += NORMAL_RESERVE; // reserve worst-case on ATTEMPT, before any work
    }
    const parseBudget = Math.max(0, INVOCATION_SUBREQUEST_BUDGET - invocationSpent
      + (isExport ? EXPORT_QUERY_BUDGET : NORMAL_RESERVE));
    const attempt: ParseAttempt = { written: new Map(), pricingSessions };
    try {
      const spent = await parseOne(msg.body, env, attempt, parseBudget);
      msg.ack();
      if (!isExport) {
        invocationSpent += spent - NORMAL_RESERVE; // release the up-front reserve, charge the ACTUAL cost
        if (invocationSpent >= INVOCATION_SUBREQUEST_BUDGET) deferRest = true;
      }
    } catch (e) {
      // This message threw after an unknown amount of D1 work (a chatty transcript can throw well past
      // writeSession's batches; parseOne returns no count on the throw path). Charge the invocation
      // conservatively by DEFERRING the rest of the batch BEFORE any branch/continue below — a failed heavy
      // or stale write must not be followed by more D1 work that re-hits the cap (Codex round 5 finding 3 /
      // round 6 finding 3: the guarded-stale `continue` used to exit before the defer flag was set).
      deferRest = true;
      if (e instanceof ExportRetry) {
        // A retryable transient failure. Export raising sites already forced the file back to 'pending';
        // an owner-tagged reservation deferral deliberately leaves it 'reserved'. Do NOT markError in either
        // case: retry the exact message/capability. Even if retries exhaust to the DLQ, the non-terminal row
        // remains visible to pipeline-stuck alerts and the files/check healing path.
        msg.retry();
        continue;
      }
      if (e instanceof IndexWriteSupersededError) {
        // A newer generation owns the shard; retry source/canonical selection, not its error flip.
        console.log(JSON.stringify({ event: 'parse.superseded_write', file_id: msg.body.file_id }));
        msg.retry();
        continue;
      }
      if (isTransientD1Error(e)) {
        // A transient D1 blip (lost connection / colo reset), NOT a content error. parseOne is idempotent
        // under max_concurrency:1, so retry the exact message rather than stamping a terminal 'error' the
        // file can only escape via a re-upload/reindex. Emit parse.retry (NOT parse.error) so the
        // parse-errors alert stays quiet on blips; the file is left un-flipped (stays 'pending' if it never
        // reached markParsed → files/check re-enqueues) and, if retries exhaust, the message is preserved on
        // the DLQ. Mirrors the export path's ExportRetry handling above.
        console.log(JSON.stringify({ event: 'parse.retry', file_id: msg.body.file_id, error: String(e) }));
        msg.retry();
        continue;
      }
      console.log(JSON.stringify({ event: 'parse.error', file_id: msg.body.file_id, error: String(e) }));
      // Guarded by content_hash (when the message carries one): a throw partway through parseOne
      // for a stale message must not clobber a row a re-upload has already moved on from — the
      // fresh message owns that row now and is responsible for its own success/failure outcome.
      // Without this guard, a slow/retried stale delivery throwing (e.g. r2_object_missing on an
      // R2 key a re-upload since overwrote) could flip a row the fresh parse already marked
      // 'parsed' back to 'error', or race the fresh parse's own writes.
      const sourceHash = msg.body.content_hash ?? attempt.sourceHash;
      const guarded = sourceHash !== undefined;
      const errStmt = env.DB.prepare(
        `UPDATE files SET parse_state = 'error', parse_error = ?2 WHERE id = ?1${guarded ? ' AND content_hash = ?3' : ''}`,
      );
      const errUpdate = await (guarded
        ? errStmt.bind(msg.body.file_id, String(e).slice(0, 2000), sourceHash)
        : errStmt.bind(msg.body.file_id, String(e).slice(0, 2000))
      ).run();
      if (guarded && (errUpdate.meta?.changes ?? 0) === 0) {
        // The row has already moved on — the fresh message owns it. Skip the session-error flip
        // and recovery-kick below entirely: they exist to recover from THIS file's failure, and
        // this file's failure is stale (its bytes/row no longer describe current reality).
        msg.retry();
        continue;
      }
      // Otherwise a failed reparse leaves index_state='parsing' forever and /api/v1/status never
      // surfaces the error. No-op when the file has no session_id (nothing was ever indexed), and
      // — guarded — when a DIFFERENT file is already the session's canonical: that means some
      // other valid copy already indexed successfully and remains the source of truth, so this
      // failure (of a copy that was never canonical, or has since been superseded) must not
      // clobber a perfectly good session back to 'error'.
      //
      // Deliberately does NOT clear the session's old blocks/blocks_fts/usage rows here (unlike
      // the zero-turn branch in parseOne, which DOES clear them). The two cases differ: zero-turn
      // means we successfully read the new content and know it's genuinely empty; a throw here
      // (the flagship case is r2_object_missing) means we could NOT read the raw content at
      // all — the existing index rows may be the ONLY surviving trace of the session. This
      // system is preservation-first: serving stale-but-labeled (index_state='error') data beats
      // permanently destroying the last copy of a session that a transient/permanent read
      // failure happened to hit. search()/getSession()/listSessions() all surface index_state in
      // their response shape, so callers can filter or flag on it themselves.
      const fileRow = await env.DB.prepare('SELECT session_id FROM files WHERE id = ?1 AND session_id IS NOT NULL')
        .bind(msg.body.file_id)
        .first<{ session_id: string }>();
      if (fileRow) {
        const updated = await env.DB.prepare(
          `UPDATE sessions SET index_state = 'error'
           WHERE session_id = ?1
             AND ((?3 IS NULL AND (canonical_file_id IS NULL OR canonical_file_id = ?2))
               OR EXISTS (SELECT 1 FROM session_rollup_state WHERE session_id = ?1 AND generation = ?3))
             ${guarded ? 'AND EXISTS (SELECT 1 FROM files WHERE id = ?2 AND content_hash = ?4)' : ''}
           RETURNING session_id`,
        )
          .bind(fileRow.session_id, msg.body.file_id, attempt.written.get(fileRow.session_id) ?? null,
            ...(guarded ? [sourceHash] : []))
          .first<{ session_id: string }>();
        if (updated) await syncCommittedCatalog(env, [fileRow.session_id], 0);
        // A recovery-kicked duplicate (reason: 'recover') failing does NOT match the guard above:
        // canonical_file_id still points at the session's ORIGINAL canonical file until some
        // recovery attempt actually succeeds, so this predicate would otherwise halt the chain the
        // moment a second (or third...) candidate also throws. Continue unconditionally for
        // 'recover' messages instead. Termination is guaranteed — each failed attempt flips exactly
        // one file to 'error', and chooseRecoveryCandidate excludes error/skipped files, so the
        // candidate pool strictly shrinks every time.
        if (updated || msg.body.reason === 'recover') {
          // This file was (or would have been) canonical for the session, or is itself a recovery
          // attempt that just failed — either way, look for another valid duplicate (even a
          // previously-superseded one, freed up now that this file is 'error') and kick its parse
          // so the session can recover automatically instead of staying errored until a manual
          // reindex. Runs on every retry attempt too; harmless — the hash-guarded markParsed and
          // idempotent writeSession absorb duplicate recovery attempts. markPendingAndEnqueue
          // flips the candidate to 'pending' before sending — chooseRecoveryCandidate can return a
          // 'superseded' (terminal) file, and leaving it terminal while its recovery message is
          // in flight would strand the session if that message is ever dropped/dead-lettered:
          // files/check only re-enqueues non-terminal rows.
          const recovery = await chooseRecoveryCandidate(fileRow.session_id, msg.body.file_id, env);
          // force: this recover kick IS the recovery mechanism, not a redundant heal — re-parse the chosen
          // candidate even if it happens to carry a fresh reservation (round 15, 3608955878 centralized gate).
          if (recovery) await markPendingAndEnqueue(recovery, 'recover', env, { force: true });
        }
      }
      // This message threw AFTER doing an unknown amount of D1 work (a chatty transcript can throw well
      // past writeSession's delete/insert batches), and parseOne returns no subrequest count on the throw
      // path — so we can't charge the invocation budget precisely. Conservatively DEFER the rest of the
      // batch: a failed heavy write must not be followed by more D1 work that re-hits the ~1000-subrequest
      msg.retry();
    }
  }

  // Price the union of sessions whose usage this invocation actually changed, once for the WHOLE
  // batch. Per-session passes cost extra subrequests, but an unscoped pass would walk unrelated
  // recovery debt on every ingest delivery — even a stale/skipped/no-op one.
  //
  // Skipped entirely, not deferred, when the budget is already spent: the nightly pass exists and
  // will pick these rows up. Trading a deferred (re-delivered, re-parsed) message for a dollar
  // figure arriving a few hours sooner is a bad trade.
  if (pricingSessions.size > 0 && invocationSpent + PRICING_SUBREQUESTS < INVOCATION_SUBREQUEST_BUDGET) {
    // Failure must not fail the batch: every message is already acked, the sessions are indexed
    // and searchable, and an unpriced row is a NULL the nightly pass is designed to find. A throw
    // here would re-deliver work that already succeeded.
    await priceUsage(env.DB, { sessionIds: [...pricingSessions], maxRows: PRICING_MAX_ROWS }).catch((e: unknown) =>
      console.log(
        JSON.stringify({
          event: 'hub.pricing.batch_pass_failed',
          error: e instanceof Error ? e.message : String(e),
        }),
      ),
    );
  }
}

/** Rows the end-of-batch pass may price, chosen so its cost matches PRICING_SUBREQUESTS exactly.
 *
 * Left unbounded it defaults to PRICING_READ_BATCH (500), which is one read plus FIVE write
 * batches — so the reservation understated the real cost by 5 and a batch finishing just under
 * the cap could overshoot it. That is precisely the breach the reserve-on-attempt machinery above
 * exists to prevent, and it does not fail loudly: you get a Worker killed mid-invocation.
 *
 * PRICING_WRITE_BATCH rows is exactly one write batch. Anything the invocation wrote beyond that
 * stays NULL until the nightly pass, which is the correct trade — this hook is a latency
 * optimisation for the common case (a handful of sessions, tens of turns), not the mechanism that
 * guarantees coverage. */
const PRICING_MAX_ROWS = PRICING_WRITE_BATCH;

/** What the end-of-batch pricing pass costs, and what the guard above reserves: the `loadPrices`
 * query (1), one read (1), one write batch (1). Counting `loadPrices` matters — it is a real
 * round trip the first draft of this constant forgot. The `sessions.cost_*` refresh the pass also
 * performs adds no term: its statements ride inside that same write batch (so the two commit
 * together), and a db.batch is one subrequest regardless of how many statements it holds. */
const PRICING_SUBREQUESTS = 3;

/** Defer a message to a later invocation without burning its delivery-attempt budget: ack + re-enqueue a
 * fresh copy (a fresh message resets max_retries). Fall back to retry() only if the re-send itself throws,
 * so the message is never dropped. */
async function deferMessage(msg: Message<ParseMessage>, env: Env): Promise<void> {
  try {
    await env.PARSE_QUEUE.send(msg.body);
    msg.ack();
  } catch {
    msg.retry();
  }
}

/** Cheap export-archive detection straight from the queue message's r2 key (raw/{machine}/{store}/
 * {relpath...}) — lets consumeParseBatch reserve the one-export-slice-per-invocation budget BEFORE any
 * DB read or parse, so a slice that throws after doing work can't free the budget for a second slice. */
function isExportArchiveKey(r2Key: string): boolean {
  const parts = r2Key.split('/');
  if (parts.length < 4 || parts[0] !== 'raw') return false;
  return detect(parts[2]!, parts.slice(3).join('/')).kind === 'export-archive';
}

// parseOne returns the approximate D1 SUBREQUEST count it issued (each .first / .run / db.batch is one),
// so consumeParseBatch can hold a single invocation-wide budget across every message in the batch (see
// INVOCATION_SUBREQUEST_BUDGET). The count is dominated by writeSession / parseExportInto; the surrounding
// lookups/guards are folded in as small fixed terms — precision isn't needed, the budget is a coarse gate.
async function parseOne(job: ParseMessage, env: Env, attempt: ParseAttempt, budget: number): Promise<number> {
  const file = await env.DB.prepare(
    'SELECT id, machine_id, store, relpath, r2_key, size, mtime, harness, session_id, content_hash, parse_state, reserved_at, reserved_by, reservation_generation FROM files WHERE id = ?1',
  )
    .bind(job.file_id)
    .first<FileRow>();
  if (!file) return 1;
  attempt.sourceHash = file.content_hash;

  // Consume-time reservation guard (round 15, 3608955874): a row a live export cleanup has FRESH-reserved
  // must be re-parsed ONLY by that cleanup's owner-tagged send-late message. A redundant queued 'upload'/'files-check'/
  // 'reindex' message — one that raced the reserve flip (which now also flips 'pending' siblings) — would
  // otherwise re-parse the sibling as an ordinary upload, mark it 'parsed' behind the reserve cursor, and let
  // it escape the send-late set while the owner's delete removes the shared session. No-op such a message; the
  // reservation owner's replacement re-parses the row later. A changed-bytes re-upload stays reserved but
  // upgrades its stored intent/hash to upload, so it also waits for the ordering-safe owner delivery.
  const ownsReservation =
    file.parse_state === 'reserved' &&
    job.reservation_owner !== undefined &&
    job.reservation_owner === file.reserved_by &&
    job.reservation_generation !== undefined &&
    job.reservation_generation === file.reservation_generation;
  const reservationTagged = job.reservation_owner !== undefined || job.reservation_generation !== undefined;
  // An owner-tagged message is a capability for one exact reservation generation. Once that reservation
  // has been refreshed, healed, or explicitly released for a restart, never let the old capability fall
  // through merely because the row is no longer fresh (3609611903).
  if (reservationTagged && !ownsReservation) {
    console.log(JSON.stringify({ event: 'parse.skipped_stale_reservation_delivery', file_id: file.id, reason: job.reason }));
    return 1;
  }
  if (!ownsReservation && isFreshReservation(file)) {
    console.log(JSON.stringify({ event: 'parse.skipped_fresh_reservation', file_id: file.id, reason: job.reason }));
    return 1;
  }
  const reservationDelivery: ReservationDelivery = ownsReservation
    ? { owner: job.reservation_owner!, generation: job.reservation_generation! }
    : null;

  // Reject a stale message at the source, before any R2 read or write: if this row's
  // content_hash has already moved on from what this message was enqueued for, a re-upload beat
  // this delivery and a fresher message already owns the current bytes. Catching this here — not
  // only in the per-branch hash-guarded markParsed calls below — matters most for the main parse
  // path, where writeSession() is otherwise unconditional: without this early return, a stale
  // parse could replace a session's blocks/FTS/usage with OLD content and flip index_state back
  // to 'ready' BEFORE markParsed ever notices the mismatch, serving stale search/session reads
  // even while the files row correctly stays 'pending'. The hash-guarded markParsed calls below
  // stay in place as defense in depth (e.g. a mismatch introduced mid-parse, after this check
  // already passed). Messages enqueued before content_hash existed carry it as undefined and
  // skip this check entirely, same as every other hash guard in this file.
  if (job.content_hash !== undefined && file.content_hash !== job.content_hash) return 2;

  // A changed upload refreshes its owner-tagged message immediately, including while the owner's cleanup is
  // still deleting. Keep that message behind the ordering barrier: only a parsed (successful cleanup) or error
  // (corrupt cleanup) owner has completed its reserve/delete window. Re-enqueueing retains the exact capability
  // and places it behind the owner's already-queued continuation (3609651684).
  if (reservationDelivery !== null) {
    const owner = await env.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(reservationDelivery.owner)
      .first<{ parse_state: string }>();
    if (owner !== null && owner.parse_state !== 'parsed' && owner.parse_state !== 'error') {
      try {
        await env.PARSE_QUEUE.send(job);
      } catch (e) {
        console.log(JSON.stringify({ event: 'parse.reservation_owner_defer_retry', file_id: file.id, owner: reservationDelivery.owner, error: String(e) }));
        throw new ExportRetry('reservation-owner deferral send transient failure');
      }
      console.log(JSON.stringify({ event: 'parse.deferred_reservation_owner', file_id: file.id, owner: reservationDelivery.owner }));
      return 3;
    }
  }

  const det = detect(file.store, file.relpath, file.machine_id);

  if (det.kind === 'subagent-meta') {
    const linked = await linkSubagentMeta(file, env, Math.max(0, budget - 3));
    await markParsed(file.id, env, 'parsed', undefined, undefined, file.content_hash);
    return 3 + linked;
  }
  if (det.kind === 'export-archive') {
    // A 'send-late' continuation (round 15, 3608955881) resumes ONLY the recover fan-out from the carried
    // cursor — the owner is already terminal 'parsed', so there is no R2 read, no write, no cleanup to redo.
    if (job.cleanup_phase === 'send-late') {
      try {
        return 2 + (await fanOutRecover(file, env, job.reason, job.content_hash ?? file.content_hash, 0, job.send_cursor ?? 0));
      } catch (e) {
        console.log(JSON.stringify({ event: 'parse.export.send_late_retry', file_id: file.id, cursor: job.send_cursor ?? 0, error: String(e) }));
        throw new ExportRetry('send-late fan-out transient failure');
      }
    }
    // The one-export-slice-per-invocation reservation is applied by consumeParseBatch before we get here;
    // the actual per-invocation subrequest count comes back from parseExportInto for the batch budget.
    //
    // PIN the guard hash (Codex round 8): a LEGACY message enqueued before ParseMessage carried
    // content_hash arrives with job.content_hash undefined. Propagating that undefined through a multi-slice
    // export parse disables EVERY per-slice recheck, cleanup guard and markParsed guard for the whole parse,
    // so a mid-parse re-upload could resume an old-ZIP offset against new bytes or run unguarded cleanup — a
    // real silent gap. Fall back to the file row's hash as loaded at THIS parse's start (file was read once
    // above, before any R2 read), so continuations are pinned to the bytes this parse actually read. NOT a
    // fresh read at send time, which would pin to post-re-upload bytes and defeat the guard. Only the first
    // legacy slice is unguarded; every continuation it enqueues carries this hash.
    return 2 + (await parseExportInto(
      file,
      env,
      attempt.pricingSessions,
      job.reason,
      job.content_hash ?? file.content_hash,
      job.offset ?? 0,
      job.cleanup_cursor,
      job.cleanup_phase,
      job.kick_cursor,
      job.reservation_count ?? 0,
      reservationDelivery,
    ));
  }
  if (!det.sessionId || !SINGLE_SESSION_HARNESSES.has(det.harness)) {
    await markParsed(file.id, env, 'skipped', undefined, undefined, job.content_hash);
    return 2;
  }

  const canonical = await chooseCanonical(det.sessionId, env);
  // Only supersede this file in favor of an ALREADY-PARSED canonical. If the preferred copy is
  // still pending (or errored), superseding this valid duplicate now — before the preferred copy
  // has actually proven it can parse — would ack this message and, if the preferred copy then
  // fails permanently, leave the session unindexed with no valid copy left to recover it from.
  // Parse this file anyway; if a higher-priority copy parses successfully later, it supersedes
  // this one at that point (see the supersede-losers step below). With max_concurrency: 1 on the
  // parse queue (wrangler.jsonc) there's no other consumer running concurrently, so this and the
  // post-parse recheck below only matter across retries/redeliveries of THIS message, not a
  // concurrent writer — the canonical decision can still go stale between a retry attempt and an
  // intervening successful delivery of another copy.
  if (canonical !== null && canonical.id !== file.id && canonical.parseState === 'parsed') {
    await env.DB.prepare("UPDATE files SET parse_state = 'superseded' WHERE id = ?1").bind(file.id).run();
    return 3;
  }

  const obj = await env.RAW.get(file.r2_key);
  if (!obj) throw new Error(`r2_object_missing:${file.r2_key}`);

  const parsed = await parseObject(det.harness, det.sessionId, obj);
  if (det.parentSessionId) parsed.parentSessionId = det.parentSessionId;

  // An Antigravity history.jsonl names each conversation's workspace. Record it before this file can
  // reach any terminal state, so a failure retries instead of stranding a 'parsed' file whose map
  // never landed, and independently of whether the log yielded prompt turns.
  // Sessions it moves reach the shard catalogs through the final sync below or, on an early return,
  // through the durable outbox the queue handler reconciles after every batch.
  const workspaces = parsed.conversationWorkspaces && (file.store === 'agy' || file.store === 'antigravity')
    ? await recordAntigravityWorkspaces(file, parsed.conversationWorkspaces, env)
    : { spent: 0, movedSessionIds: [] };
  const workspaceSpent = workspaces.spent;
  budget -= workspaceSpent;

  if (parsed.turns.length === 0) {
    // Every line was malformed or an unsupported envelope shape — nothing indexable came out of
    // this parse. Marking it 'parsed' anyway would let it win canonical selection (by priority)
    // over a lower-priority duplicate that DID produce a real session, permanently losing that
    // session's content with no automatic recovery path. Neither 'error' nor 'skipped' is
    // canonical-eligible (chooseCanonical deprioritizes both below), so a valid duplicate — if
    // one exists — remains free to become or stay canonical.
    const state = parsed.stats.parseErrorLines > 0 ? 'error' : 'skipped';
    const parseError = state === 'error' ? `empty_parse:${parsed.stats.parseErrorLines}/${parsed.stats.lines} lines malformed` : null;
    let cleanupSpent = 0;
    const { updated } = await markParsed(file.id, env, state, file.size, parseError, file.content_hash);
    // A re-upload can change this row's content_hash while this parse was reading the OLD R2
    // body. If the row no longer matches the hash this message was enqueued for, a fresher
    // message already re-enqueued the new content — leave everything else alone.
    if (!updated) return 4 + workspaceSpent;

    if (det.sessionId) {
      const session = await env.DB.prepare('SELECT canonical_file_id FROM sessions WHERE session_id = ?1')
        .bind(det.sessionId)
        .first<{ canonical_file_id: number | null }>();
      if (session?.canonical_file_id === file.id) {
        // This file WAS the session's canonical, and the search index still reflects its OLD,
        // actually-parseable content — now stale, since the current bytes produced nothing.
        // Clear index rows and titles from those old bytes (keep the sessions row itself so
        // facets/raw access still resolve) and mark the session errored.
        const sourceComplete =
          parsed.stats.parseErrorLines === 0 && (parsed.stats.skippedLineTypes['oversized-line'] ?? 0) === 0;
        cleanupSpent += await clearSessionDerived(det.sessionId, file, env, false, sourceComplete, file.content_hash, attempt.written);
        cleanupSpent += await syncCommittedCatalog(env, [det.sessionId], Math.max(0, budget - 10 - cleanupSpent));
      }
      // A recovery-kicked duplicate (reason: 'recover') parsing to zero turns instead of throwing
      // doesn't match the canonical check above: canonical_file_id still points at the session's
      // ORIGINAL canonical file until some recovery attempt actually succeeds — same reasoning as
      // the catch path's 'recover' continuation. The session's index_state is already 'error'
      // from that original failure, so there's nothing of THIS file's to clear; just continue the
      // chain. Termination is guaranteed the same way: chooseRecoveryCandidate excludes
      // error/skipped files, and this parse just flipped this one to error/skipped above.
      if (session?.canonical_file_id === file.id || job.reason === 'recover') {
        // If a valid duplicate exists (even a previously-superseded one — this file's demise
        // frees it up again), kick its parse so the session recovers automatically instead of
        // staying errored until a manual reindex. See the catch path above for why
        // markPendingAndEnqueue (not a raw send) matters: the candidate can be terminal
        // ('superseded'), and it must not stay that way while its recovery message is in flight.
        const recovery = await chooseRecoveryCandidate(det.sessionId, file.id, env);
        // force: the recover kick IS the recovery mechanism (round 15, 3608955878) — see the catch path above.
        if (recovery) await markPendingAndEnqueue(recovery, 'recover', env, { force: true });
      }
    }
    return 10 + cleanupSpent + workspaceSpent;
  }

  // The sibling .meta.json may have already been parsed (and found no sessions row yet,
  // see linkSubagentMeta below) — read it directly so meta-before-transcript ordering
  // doesn't lose the link. Transcript-before-meta is covered by linkSubagentMeta below.
  if (det.kind === 'subagent') {
    const meta = await readSiblingMeta(file.r2_key, env);
    if (meta?.toolUseId) parsed.parentToolUseId = meta.toolUseId;
  }
  if ((det.harness === 'agy' || det.harness === 'antigravity') && parsed.parentSessionId && !parsed.cwd) {
    const meta = await readAntigravitySubagentMeta(
      file.machine_id,
      file.store,
      parsed.parentSessionId,
      det.sessionId,
      env,
    );
    if (meta?.cwd) parsed.cwd = meta.cwd;
  }
  // Top-level Antigravity CLI transcripts never record their workspace; history.jsonl does.
  if ((det.harness === 'agy' || det.harness === 'antigravity') && !parsed.cwd && !parsed.parentSessionId) {
    const known = await env.DB.prepare(
      'SELECT cwd FROM agy_workspaces WHERE machine_id = ?1 AND store = ?2 AND conversation_id = ?3',
    )
      .bind(file.machine_id, file.store, det.sessionId)
      .first<{ cwd: string }>();
    if (known) parsed.cwd = known.cwd;
  }

  // The parse queue runs with max_concurrency: 1 (wrangler.jsonc), so there's no other consumer
  // executing concurrently — this recheck is no longer closing a live concurrent-writer race.
  // What it still covers: this exact message being retried (e.g. after a transient failure past
  // this point on a previous attempt) with another, better copy having successfully delivered
  // and completed in between — the pre-parse check at the top of this function only reflects
  // state as of THIS attempt's start, which can be stale by the time a retry reaches here.
  // Recheck immediately before writeSession, but against the best ALREADY-PARSED candidate, not
  // chooseCanonical()'s single preferred row — that row can be merely 'pending' (e.g. A pending
  // at priority 0, B parsed and canonical at priority 1): chooseCanonical returns A (better
  // priority, regardless of state), so a naive `.parseState === 'parsed'` check on IT would miss
  // that B is the best PROVEN copy and let a lower-priority C clobber B anyway. chooseBestParsed
  // only considers 'parsed' rows, with this file folded into the same ranking, so it correctly
  // says "no" both when nothing beats this file AND when this file (not yet parsed) is itself the
  // best of the bunch (e.g. better-priority A parsing after worse-priority B already did — A must
  // proceed and later supersede B, not supersede itself).
  const outranking = await chooseBestParsed(det.sessionId, file.id, env);
  if (outranking !== null) {
    await env.DB.prepare("UPDATE files SET parse_state = 'superseded' WHERE id = ?1").bind(file.id).run();
    return 5 + workspaceSpent;
  }

  // Recheck immediately before the index_state flip + writeSession: everything from R2.get()
  // through chooseBestParsed above is async and can take a while (large transcripts, D1
  // round-trips), so a re-upload can land at any point in that window. Catching it here — as
  // close to the write as the code structure allows — narrows, but per the belt-and-braces check
  // after writeSession below, doesn't have to fully close, the remaining gap.
  if (job.content_hash !== undefined) {
    const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1')
      .bind(file.id)
      .first<{ content_hash: string }>();
    if (recheck?.content_hash !== job.content_hash) return 6 + workspaceSpent;
  }

  const written = attempt.written;
  const wrote = await writeSession(parsed, file, env, written, attempt.pricingSessions);
  // The ready upsert checked the source atomically; markParsed covers the later window too.
  const { updated } = await markParsed(file.id, env, 'parsed', file.size, undefined, file.content_hash,
    { sessionId: det.sessionId, generation: written.get(det.sessionId)! });
  if (!updated) {
    await revertSlice(written, env);
    const catalogSpent = await syncCommittedCatalog(env, [det.sessionId], Math.max(0, budget - 11 - wrote));
    return 8 + wrote + catalogSpent + workspaceSpent;
  }
  // The recheck above already proved nothing PARSED outranks this file, so it's safe to claim the
  // supersede-others role unconditionally here (max_concurrency: 1 means nothing else could have
  // become 'parsed' in between). A worse-priority file that wrote because the preferred copy was
  // still unparsed must not claim that role — the preferred copy supersedes this one itself once
  // IT completes and runs its own recheck; that's exactly the case the recheck above filters out.
  await env.DB.prepare(`UPDATE files SET parse_state = 'superseded'
    WHERE session_id = ?1 AND id != ?2 AND parse_state = 'parsed'
      AND ${mainWriteGuard(1, 3, 2, 4)}
      AND EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND canonical_file_id = ?2 AND index_state = 'ready')`)
    .bind(det.sessionId, file.id, written.get(det.sessionId), file.content_hash)
    .run();
  const catalogSpent = await syncCommittedCatalog(
    env,
    [det.sessionId, ...workspaces.movedSessionIds],
    Math.max(0, budget - 11 - wrote),
  );

  console.log(
    JSON.stringify({
      event: 'parse.done',
      file_id: file.id,
      session: det.sessionId,
      harness: det.harness,
      turns: parsed.turns.length,
      lines: parsed.stats.lines,
      parse_error_lines: parsed.stats.parseErrorLines,
      skipped: parsed.stats.skippedLineTypes,
    }),
  );
  return 11 + wrote + catalogSpent + workspaceSpent;
}

/**
 * Ingest an official-export ZIP: fan it out into per-conversation sessions. The archive itself
 * is not a single session (files.session_id stays NULL, so it never enters canonical dedupe), and
 * export only BACKFILLS — a conversation already owned by a live CDP capture (chatgpt-web/
 * claude-web store) is left untouched, so re-running an old export can't overwrite fresher
 * captured content. A conversation captured LATER by CDP still wins automatically: its own file
 * (session_id set) becomes canonical and its writeSession overwrites the export-written row.
 */
/**
 * Fail an export file the preservation-first way: mark the file 'error' (hash-guarded), and if we
 * still own the row, flip every session it is canonical for to index_state='error' (their raw ZIP
 * can no longer reconstruct them — loadNormalized/raw return null), then kick the sibling-archive
 * recovery so an overlapping export copy can re-claim any of them. Shared by the corrupt/invalid
 * path and the missing-R2-object path; both leave archive rows (files.session_id NULL) that the
 * generic consumer catch can't flip on its own.
 */
// files.parse_state flips (failExportFile's owned-session errors; the cleanup RESERVE phase's sibling
// 'pending' reservations) go out in db.batch chunks of this many statements — one subrequest per chunk
// (mirrors writeSession's 90-row INSERT batching), keeping a flip over thousands of rows comfortably under
// the ~1000 subrequest cap.
const FLIP_BATCH_CHUNK = 90;

async function failExportFile(
  file: ExportFileRow,
  env: Env,
  contentHash: string | undefined,
  errorLabel: string,
  msgReason: ParseMessage['reason'],
  kickCursor: number,
  reservationCount: number,
  reservationDelivery: ReservationDelivery,
): Promise<number> {
  let spent = 0;
  const owned = await env.DB.prepare('SELECT session_id FROM sessions WHERE canonical_file_id = ?1').bind(file.id).all<{ session_id: string }>();
  spent += 1;

  // FLIP-EARLY (round 12): if this corrupt file owned any conversations, RESERVE the store's 'parsed'
  // siblings BEFORE stamping 'error' — via the SAME paged, batched, hash-pinned reserveSiblings primitive as
  // the cleanup path (recover from ANY machine: export rows carry session_id NULL and conversation ids are
  // globally unique per account). This replaces the old unbounded `for (sibling) markPendingAndEnqueue` loop
  // (2 subrequests/sibling) that, running AFTER markParsed('error'), would breach the cap for a store with
  // many siblings, throw, and — because the retry found the file already 'error' → early-returned — never
  // complete the fan-out. Stamping 'error' only AFTER reservation completes makes that trap structurally
  // impossible: a retry re-enters with the file NOT yet 'error' and resumes the flips at kick_cursor. Same
  // flip-early invariant as the round-11 cleanup success path.
  if (owned.results.length > 0) {
    // Serialize per store (round 14): the corrupt-path fan-out honors the same defer-on-contention as the
    // cleanup path. Only on the INITIAL entry (kickCursor === 0) — a reserve continuation already owns the
    // store, so it must resume, not re-defer. If another cleanup holds the store, re-enqueue this corrupt
    // parse (no kick_cursor) with backoff and stop WITHOUT marking 'error' (nothing mutated).
    if (kickCursor === 0) {
      const contended = await anotherCleanupHoldsStore(file, env);
      spent += 1;
      if (contended) {
        try {
          await env.PARSE_QUEUE.send({ file_id: file.id, r2_key: file.r2_key, reason: msgReason, content_hash: contentHash, ...reservationFields(reservationDelivery) });
        } catch {
          await forcePending(file, env, contentHash, reservationDelivery);
          console.log(JSON.stringify({ event: 'parse.export.error_defer_send_failed', file_id: file.id }));
          throw new ExportRetry('failExportFile contention defer send failed');
        }
        console.log(JSON.stringify({ event: 'parse.export.error_deferred', file_id: file.id }));
        return spent;
      }
    }
    let expectedReservations = reservationCount;
    if (kickCursor > 0) {
      // Corrupt-archive reservation can span the same long queue windows as successful cleanup. Refresh the
      // pages already reserved before advancing the cursor; otherwise files/check may heal the prefix after
      // one hour and the eventual error fan-out can no longer recover sessions from it (3609060889).
      const refreshed = await refreshOwnedReservations(file, env);
      spent += 1;
      if (refreshed < expectedReservations) {
        // Some or all of the prefix was reclaimed before this continuation resumed. Release EVERY survivor
        // before restarting at page zero; otherwise the new attempt starts with reservation_count=0 while
        // silently inheriting an old prefix, and a second partial loss can satisfy the under-counted guard.
        // Released rows return to the state implied by their durable intent, and the
        // generation bump invalidates any owner-tagged delivery selected before the restart (3609611903).
        await releaseOwnedReservations(file, env);
        spent += 1;
        try {
          await env.PARSE_QUEUE.send({ file_id: file.id, r2_key: file.r2_key, reason: msgReason, content_hash: contentHash, ...reservationFields(reservationDelivery) });
        } catch {
          await forcePending(file, env, contentHash, reservationDelivery);
          throw new ExportRetry('failExportFile lost-reservation restart send failed');
        }
        console.log(
          JSON.stringify({
            event: 'parse.export.error_reservations_healed_away',
            file_id: file.id,
            kick_cursor: kickCursor,
            expected: expectedReservations,
            refreshed,
          }),
        );
        return spent;
      }
      expectedReservations = refreshed;
    }
    const r = await reserveSiblings(file, env, contentHash, kickCursor, spent);
    spent += r.spent;
    expectedReservations += r.reserved;
    if (r.superseded) return spent; // a fresher re-upload owns the file; it runs its own parse + fan-out
    if (!r.complete) {
      // Over budget mid-reservation → re-enqueue a continuation (kick_cursor advanced), STILL NOT 'error'.
      try {
        await env.PARSE_QUEUE.send({
          file_id: file.id,
          r2_key: file.r2_key,
          reason: msgReason,
          content_hash: contentHash,
          kick_cursor: r.kickCursor,
          reservation_count: expectedReservations,
          ...reservationFields(reservationDelivery),
        });
      } catch {
        await forcePending(file, env, contentHash, reservationDelivery);
        console.log(JSON.stringify({ event: 'parse.export.error_reserve_send_failed', file_id: file.id, kick_cursor: r.kickCursor }));
        throw new ExportRetry('failExportFile reserve continuation send failed');
      }
      console.log(JSON.stringify({ event: 'parse.export.error_reserve', file_id: file.id, kick_cursor: r.kickCursor, done: false }));
      return spent;
    }
  }

  // Reservation complete (or nothing to recover) → NOW stamp the file 'error' (hash-guarded).
  const { updated } = await markParsed(file.id, env, 'error', file.size, errorLabel, contentHash);
  spent += 1;
  if (!updated) return spent; // a fresher re-upload already owns this row — its message handles the state
  // Flip every owned session to 'error' in db.batch CHUNKS (round 9 finding 5): one subrequest per 90 rows,
  // so ~950 owned rows cost ~11 subrequests rather than one .run() each.
  for (let i = 0; i < owned.results.length; i += FLIP_BATCH_CHUNK) {
    const chunk = owned.results.slice(i, i + FLIP_BATCH_CHUNK);
    await env.DB.batch(chunk.map(({ session_id }) => env.DB.prepare(`UPDATE sessions SET index_state = 'error'
      WHERE session_id = ?1 AND canonical_file_id = ?2
        AND EXISTS (SELECT 1 FROM files WHERE id = ?2 AND content_hash = ?3)
        AND ?4 IS (SELECT generation FROM session_rollup_state WHERE session_id = ?1)`)
      .bind(session_id, file.id, contentHash ?? file.content_hash, file.readyGenerations.get(session_id) ?? null)));
    spent += 1;
  }
  spent += await syncCommittedCatalog(env, owned.results.map((row) => row.session_id), Math.max(0, EXPORT_QUERY_BUDGET - spent));
  // SEND-LATE (round 12): fan out recover messages to exactly the 'reserved' siblings via the SAME helper —
  // paged, failed sends charged to budget, aborting after EXPORT_SEND_FAILURE_LIMIT consecutive failures. A
  // reserved sibling holds a conversation this errored file owned; its recover parse re-claims it. Recheck
  // OUR hash first (round 12 finding 3608692134): a re-upload in the post-mark window means the fresh message
  // owns the file and runs its own fan-out, so skip ours (dropped 'reserved' rows heal via files/check).
  if (owned.results.length > 0) {
    let hashStillOurs = true;
    if (contentHash !== undefined) {
      const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1').bind(file.id).first<{ content_hash: string }>();
      spent += 1;
      hashStillOurs = recheck?.content_hash === contentHash;
    }
    if (hashStillOurs) spent += await fanOutRecover(file, env, msgReason, contentHash, spent);
  }
  console.log(JSON.stringify({ event: 'parse.export.error', file_id: file.id, error: errorLabel, owned_errored: owned.results.length }));
  return spent;
}

// An export ZIP fans out to one writeSession per conversation. Writing all of a large archive (the prod
// trigger: 783 conversations) in one consumer invocation blows the ~1000-SUBREQUESTS-per-invocation cap
// — and the original code marked the file 'parsed' AFTER an unbounded write loop, so a run that silently
// stopped short still ended 'parsed' with a partial index: a silent data gap. We slice each invocation
// and re-enqueue a continuation (offset advanced) until every conversation is written, THEN a budgeted
// CLEANUP phase drains stale sessions, and only when cleanup completes does the file mark 'parsed'. The
// slice is bounded by ACTUAL D1 SUBREQUESTS (each db.batch / .first / .run is ONE subrequest — see the
// counting-model note on writeSession), not conversation count: we accumulate writeSession's subrequest
// count against EXPORT_QUERY_BUDGET and cut the slice when it's spent. Against the ~1000 cap, an 800
// budget leaves headroom for one over-budget conversation plus the post-loop meta reads. Budgets are
// `let` so tests can dial them down (__setExportBudgetsForTest) to exercise slicing with small fixtures.
export let EXPORT_QUERY_BUDGET = 800;
export const EXPORT_MAX_CONVERSATIONS_PER_SLICE = 200;
// The per-invocation subrequest budget consumeParseBatch shares across the whole batch (export + normal).
export let INVOCATION_SUBREQUEST_BUDGET = 800;
// Worst-case subrequest reservation for a SINGLE normal (non-export) transcript, mirroring the export
// reserve-on-attempt. A normal parse writes one session; the largest real session measured (a 7,686-block
// prod claude-code transcript) costs writeSession ~89 subrequests (3 + ceil(7686/90)) plus a few detection
// reads — call it ~92. 128 covers that with headroom while staying small enough that several normal parses
// still share one invocation. Reserved before parseOne so a chatty transcript can't enter the write path
// with too little headroom and blow the ~1000 cap; the actual cost parseOne reports replaces the reserve.
export let NORMAL_RESERVE = 128;
// A single conversation estimated above this many SUBREQUESTS gets its OWN invocation (its writeSession
// can't be split), so it never rides alongside other work into the ~1000 cap. Measured max realistic
// export conversation is 304 blocks (~7 subrequests) — see the PR thread — so this is defensive.
export let EXPORT_OVERSIZED_CEILING = 700;
// Only a conversation whose subrequest cost exceeds this can't be written even alone under the ~1000 cap
// (~90k blocks — effectively unreachable). The destructive skip path is gated on this, so it never
// discards a large-but-writable conversation.
export let EXPORT_OVERSIZED_SUBREQUEST_CAP = 900;
// The cleanup sibling-recovery fan-out processes siblings in pages of this size so a store with many archive
// siblings can't spend the whole invocation budget in one unbounded fan-out (round 9 finding 4). Both passes
// page by files.id: the RESERVE phase flips 'parsed' siblings to 'reserved' (spanning reserve continuations
// when it can't fit), and the SEND-LATE pass enqueues recover messages to those 'reserved' siblings.
export let EXPORT_KICK_PAGE = 50;
// Abort the SEND-LATE recover fan-out after this many CONSECUTIVE failed queue sends — a queue outage, not a
// transient blip. Stopping bounds the subrequest spend (each attempt, success or fail, is charged); the
// siblings left 'reserved' heal via files/check. Not budget-dialed; a plain module const (exported for tests).
export const EXPORT_SEND_FAILURE_LIMIT = 5;

type ReservationDelivery = { owner: number; generation: number } | null;

function reservationFields(delivery: ReservationDelivery): Pick<ParseMessage, 'reservation_owner' | 'reservation_generation'> {
  if (delivery === null) return {};
  return { reservation_owner: delivery.owner, reservation_generation: delivery.generation };
}

/** Test-only: dial the export/invocation subrequest budgets down so slicing/cleanup/deferral can be
 * exercised with tiny fixtures instead of thousands of conversations. */
export function __setExportBudgetsForTest(o: { slice?: number; invocation?: number; ceiling?: number; cap?: number; normalReserve?: number; kickPage?: number }): void {
  if (o.slice !== undefined) EXPORT_QUERY_BUDGET = o.slice;
  if (o.invocation !== undefined) INVOCATION_SUBREQUEST_BUDGET = o.invocation;
  if (o.ceiling !== undefined) EXPORT_OVERSIZED_CEILING = o.ceiling;
  if (o.cap !== undefined) EXPORT_OVERSIZED_SUBREQUEST_CAP = o.cap;
  if (o.normalReserve !== undefined) NORMAL_RESERVE = o.normalReserve;
  if (o.kickPage !== undefined) EXPORT_KICK_PAGE = o.kickPage;
}

/** Base per-conversation D1 cost, excluding the one catalog sync shared by an export slice.
 * Main invalidation, usage clear, shard fence claim + clear, machine read, fence check, and
 * finalization cost seven calls; new blocks add an allocator call and separate insert batches.
 * Export retention is off, so there are no prefix probes. */
function estimateWriteSubrequests(s: NormalizedSession): number {
  let blocks = 0;
  let usage = 0;
  for (const turn of s.turns) {
    blocks += turn.blocks.length;
    if (turn.blocks.length === 0 && turn.compaction && turn.byteStart !== undefined && turn.byteLen !== undefined) blocks++;
    if (turn.usage) usage++;
  }
  return 7 + (blocks > 0 ? 1 : 0) + Math.ceil(blocks / 90) + Math.ceil(usage / 90);
}

/** True only when the current owner archive is STRICTLY newer than ours by file mtime. Equal, NULL, or
 * unparseable mtimes return false → the caller falls through to last-write-wins (see the ownership decision
 * in runExportParse). Compared as parsed timestamps rather than lexically so mixed ISO precisions can't
 * misorder. */
function isOwnerNewer(ownerMtime: string | null, ourMtime: string | null): boolean {
  if (ownerMtime === null || ourMtime === null) return false;
  const owner = Date.parse(ownerMtime);
  const ours = Date.parse(ourMtime);
  if (Number.isNaN(owner) || Number.isNaN(ours)) return false;
  return owner > ours;
}

/** Export-aware retryable wrapper around the whole parse. ANY throw out of runExportParse is a transient
 * D1/queue outage — content errors (bad ZIP / shape drift) take the failExportFile+return path and never
 * throw. Letting such a throw reach the generic consumer catch would mark a session_id-NULL archive
 * terminal 'error' with its 'ready' rows stranded and un-re-enqueueable. So on any non-sentinel throw we
 * revert THIS invocation's writes, force the file 'pending', and raise ExportRetry (round 6 findings 5/6:
 * post-write-recheck and cleanup-phase D1 throws; also covers the R2 read and pre-write recheck). `written`
 * lives here so the wrapper can revert exactly the slice this invocation wrote. */
async function parseExportInto(
  file: FileRow,
  env: Env,
  pricingSessions: Set<string>,
  reason: ParseMessage['reason'],
  contentHash?: string,
  offset = 0,
  cleanupCursor?: string,
  cleanupPhase?: ParseMessage['cleanup_phase'],
  kickCursor?: number,
  reservationCount = 0,
  reservationDelivery: ReservationDelivery = null,
): Promise<number> {
  const written: WrittenSessions = new Map();
  try {
    const owned = await env.DB.prepare(`SELECT s.session_id, st.generation FROM sessions s
      LEFT JOIN session_rollup_state st USING (session_id) WHERE s.canonical_file_id = ?1`)
      .bind(file.id).all<{ session_id: string; generation: string | null }>();
    const exportFile: ExportFileRow = {
      ...file, readyGenerations: new Map(owned.results.map((row) => [row.session_id, row.generation])),
    };
    return 1 + await runExportParse(exportFile, env, reason, contentHash, offset, cleanupCursor, cleanupPhase, kickCursor, reservationCount, written, pricingSessions, reservationDelivery);
  } catch (e) {
    if (e instanceof ExportRetry) throw e; // raising site already reverted + restored retryable state; pass through
    return await raiseExportRetry(file, env, written, contentHash, e, reservationDelivery);
  }
}

async function runExportParse(
  file: ExportFileRow,
  env: Env,
  reason: ParseMessage['reason'],
  contentHash: string | undefined,
  offset: number,
  cleanupCursor: string | undefined,
  cleanupPhase: ParseMessage['cleanup_phase'],
  kickCursor: number | undefined,
  reservationCount: number,
  written: WrittenSessions,
  pricingSessions: Set<string>,
  reservationDelivery: ReservationDelivery,
): Promise<number> {
  const obj = await env.RAW.get(file.r2_key);
  if (!obj) {
    // The raw ZIP is gone (e.g. a reindex after the R2 object was deleted). Do NOT throw into the
    // generic consumer catch: it flips sessions by files.session_id, which is NULL for an archive
    // row, so the sessions this ZIP is canonical for would keep a stale 'ready' state that
    // loadNormalized()/raw can no longer reconstruct. Handle it like an invalid archive instead.
    return await failExportFile(file, env, contentHash, `r2_object_missing:${file.r2_key}`, reason, kickCursor ?? 0, reservationCount, reservationDelivery);
  }
  const archive = parseExportArchive(new Uint8Array(await obj.arrayBuffer()));

  // Stale-parse guard (mirrors the single-session path): a re-upload can change this row's
  // content_hash while we were reading the OLD ZIP bytes. Recheck right before writing; if it
  // moved on, a fresher message already owns the current bytes and will do its own rewrite —
  // publishing this OLD archive's sessions now would advertise stale content as ready.
  if (contentHash !== undefined) {
    const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1')
      .bind(file.id)
      .first<{ content_hash: string }>();
    if (recheck?.content_hash !== contentHash) return 2;
  }

  // A corrupt / missing-conversations.json / non-array archive is NOT a well-formed export: keep
  // whatever sessions this file owns (preservation-first) but error the file + its owned sessions,
  // so /status surfaces it instead of silently reporting the replacement as parsed. (An empty-but-
  // valid array is `valid` and falls through to normal write + cleanup, clearing what it owned.)
  if (!archive.valid) {
    return await failExportFile(file, env, contentHash, archive.error ?? 'invalid export archive', reason, kickCursor ?? 0, reservationCount, reservationDelivery);
  }

  // A NON-empty archive (recognized layout, conversations present) that parses to zero turns across
  // EVERY conversation is content-shape drift — mapping/chat_messages present but all blocks an
  // unsupported shape — not a genuinely empty export. Writing it would leave `written` empty and the
  // cleanup below would then DELETE every session this file owns, destroying good content over a
  // temporary parser gap. Treat it like an invalid archive: error the file, preserve existing
  // sessions, skip the destructive cleanup. A well-formed EMPTY array (archive.sessions.length === 0)
  // is a legitimate empty export and still falls through to clear what it owned; a MIXED archive with
  // at least one turn-bearing conversation writes normally.
  const totalTurns = archive.sessions.reduce((n, s) => n + s.turns.length, 0);
  if (archive.sessions.length > 0 && totalTurns === 0) {
    return await failExportFile(file, env, contentHash, 'export archive parsed to zero turns across all conversations (content-shape drift)', reason, kickCursor ?? 0, reservationCount, reservationDelivery);
  }

  // Session ids we actually WROTE this parse (turns > 0 and not owned by a HEALTHY live CDP
  // capture). A conversation present in the new archive but now parsing to zero turns is
  // deliberately NOT kept, so its stale rows get cleared below (same as the single-session
  // empty-parse path).
  // Process a slice of conversations starting at `offset`, bounded by BOTH the query budget (actual D1
  // work) and the conversation-count cap. `sliceEnd` is the ACTUAL position reached — the continuation
  // resumes there, not at a fixed offset+N. Any throw mid-slice (a transient D1 error) raises ExportRetry:
  // revert THIS invocation's writes and retry the same message at the same offset — never leaving a
  // half-written conversation 'ready', never reverting earlier slices a same-offset retry won't rewrite.
  const maxEnd = Math.min(offset + EXPORT_MAX_CONVERSATIONS_PER_SLICE, archive.sessions.length);
  let spent = 0;
  const catalogChanged = new Set<string>();
  const syncChangedCatalog = async (): Promise<void> => {
    if (catalogChanged.size === 0) return;
    const ids = [...catalogChanged];
    spent += await syncCommittedCatalog(env, ids, Math.max(0, EXPORT_QUERY_BUDGET - spent));
    catalogChanged.clear();
  };
  let idx = offset;
  try {
    for (; idx < maxEnd; idx++) {
      const session = archive.sessions[idx]!;
      if (session.turns.length === 0) continue; // empty conversation: consumed at zero D1 cost, cleared by cleanup
      // D1 work already done THIS invocation, EXCLUDING this conversation's own ownership lookup below — the
      // gate for the oversized cut (round 9 finding 2). `written.size` alone under-counts: a slice of many
      // healthy/oversized-skipped conversations spends real subrequests on their lookups while writing
      // nothing, so gating the cut on `written.size > 0` let a near-cap oversized conversation run after that
      // spend and breach the cap (then repeat at the same offset). `spent > 0` would over-count (this
      // conversation's own lookup), livelocking a leading oversized conversation. Snapshotting BEFORE the
      // lookup gates on prior work only, so a leading oversized conversation (spentBefore 0) still runs alone.
      const spentBefore = spent;
      const existing = await env.DB.prepare(
        `SELECT f.store, f.parse_state AS canon_state, f.mtime AS owner_mtime, s.index_state, s.canonical_file_id
         FROM sessions s JOIN files f ON f.id = s.canonical_file_id WHERE s.session_id = ?1`,
      )
        .bind(session.id)
        .first<{ store: string; canon_state: string; owner_mtime: string | null; index_state: string; canonical_file_id: number }>();
      spent += 1; // the ownership lookup above
      // Skip only a HEALTHY live capture: a chatgpt-web/claude-web canonical whose index_state is
      // 'ready'. If that live session is instead 'error'/'parsing' (or absent), let this export write
      // RECOVER it — export archive rows carry files.session_id = NULL, so chooseRecoveryCandidate()
      // can never see this backfill copy, and re-skipping would strand the session empty/errored
      // despite a usable export. A later successful web reparse (canonical = its own file) overwrites
      // this export-written row again, so the live capture still wins once it is healthy.
      const healthyLiveCapture =
        existing && (existing.store === 'chatgpt-web' || existing.store === 'claude-web') && existing.index_state === 'ready';
      if (healthyLiveCapture) continue;
      // A reason='recover' parse fills GAPS: it must only CLAIM orphaned/broken sessions, never
      // clobber one already healthily owned by a DIFFERENT (e.g. newer) archive. The recover fan-out
      // re-enqueues every sibling archive without knowing WHICH conversation was lost, so an older
      // archive's stale copy of a still-healthy conversation would otherwise overwrite it. Generalize
      // the healthy-web-capture skip: skip any conversation whose live session is 'ready' and
      // canonically owned by another non-error file. An 'upload'/'reindex' parse still wins normally —
      // last-write-wins ownership is deliberate (web-ingest round 2/7/12 tests), so this stays gated on
      // reason==='recover'. (Round 9 finding 3b keeps a lost recover SEND from silently degrading a
      // recover into a files/check 'upload' reparse.)
      const healthyOtherOwner =
        existing && existing.index_state === 'ready' && existing.canonical_file_id !== file.id && existing.canon_state !== 'error';
      if (reason === 'recover' && healthyOtherOwner) continue;
      // mtime guard (round 9 finding 3a) — applies to EVERY reason, not just recover. This PR forces many
      // archives to 'pending' (ExportRetry, dropped continuations); files/check then HEALS each as reason
      // 'upload' and re-parses it. Without this, a healed OLDER archive re-executing AFTER a newer archive
      // already claimed a conversation would win on execution order alone and overwrite the newer content.
      // So skip claiming a conversation whose current owner archive is STRICTLY newer than ours (by file
      // mtime). Gate on `otherOwner`, NOT `healthyOtherOwner`: a newer archive re-uploaded mid-flight flips
      // its owned rows to 'parsing' until its parse finishes, so requiring index_state='ready' let an older
      // healed archive writeSession over a newer owner still parsing (round 11 finding 3608613136). Skip
      // regardless of the newer owner's index_state; only its being terminally 'error' (canon dead) lets us
      // reclaim. Ties and unknown (NULL/unparseable) mtimes fall through to last-write-wins: only a
      // strictly-OLDER archive displacing a strictly-newer one is the bug — a genuinely newer upload still
      // steals from older owners (web-ingest round 2/7/12 last-write-wins tests, all same-mtime, still hold).
      const otherOwner =
        existing && existing.canonical_file_id !== file.id && existing.canon_state !== 'error' && existing.index_state !== 'error';
      if (otherOwner && isOwnerNewer(existing!.owner_mtime, file.mtime)) continue;

      // Preflight the conversation's SUBREQUEST cost. writeSession is atomic per conversation (no
      // intra-conversation cursor), so a single oversized conversation can't be sliced — it must either
      // run ALONE in its own invocation, or, if it can't fit even alone, be recorded and skipped.
      const estSubreq = estimateWriteSubrequests(session);
      if (estSubreq > EXPORT_OVERSIZED_SUBREQUEST_CAP) {
        // Cannot fit under the ~1000 SUBREQUEST cap even alone (~90k blocks). Record loudly and skip
        // (preservation-first: the raw ZIP stays in R2, nothing silently dropped). Flip the existing row to
        // 'error' ONLY if THIS file owns it (round 9 finding 1): an unqualified UPDATE would flip a session
        // whose healthy canonical row belongs to ANOTHER archive — reporting good data broken while our
        // archive still marks parsed. Qualified by canonical_file_id, a row owned by another file is left
        // untouched (logged owned:false). Measured max export conversation is 304 blocks (~7 subrequests).
        const flip = await env.DB
          .prepare(`UPDATE sessions SET index_state = 'error' WHERE session_id = ?1 AND canonical_file_id = ?2
            AND EXISTS (SELECT 1 FROM files WHERE id = ?2 AND content_hash = ?3)
            AND ?4 IS (SELECT generation FROM session_rollup_state WHERE session_id = ?1) RETURNING session_id`)
          .bind(session.id, file.id, file.content_hash, file.readyGenerations.get(session.id) ?? null)
          .first<{ session_id: string }>();
        spent += 1;
        if (flip) catalogChanged.add(session.id);
        console.log(JSON.stringify({ event: 'parse.export.oversized_conversation', file_id: file.id, session: session.id, est_subrequests: estSubreq, owned: flip !== null }));
        continue;
      }
      const projectedCatalog = sessionCatalogSyncSubrequests(env, catalogChanged.size + (catalogChanged.has(session.id) ? 0 : 1));
      if (spentBefore > 0 && (estSubreq > EXPORT_OVERSIZED_CEILING || spent + estSubreq + projectedCatalog > EXPORT_QUERY_BUDGET)) {
        // Cut BEFORE writing this conversation, deferring it to the next invocation, when EITHER:
        //  - it is oversized (> CEILING) and deserves its own invocation for cap headroom; OR
        //  - its estimated cost would push THIS slice's cumulative spend past the budget (3608782615). Two
        //    sub-ceiling-but-heavy conversations (e.g. ~600 subrequests each, budget 800) otherwise both run
        //    here: the first leaves spent ~601, the second is not > CEILING so it isn't cut, and its write
        //    breaches the ~1000 cap BEFORE the post-write `spent >= budget` check — then the same-offset retry
        //    replays the identical over-budget pair forever. Cutting on the projected cumulative spend closes
        //    that deterministic overrun.
        // Both are gated on spentBefore > 0 (this conversation's own lookup excluded), so a LEADING heavy/
        // oversized conversation still runs ALONE (it fits under the CAP) rather than re-enqueuing forever.
        break;
      }

      // Track the conversations this slice commits to writing BEFORE the write: `written.size` gates the
      // oversized cut above (a leading oversized conversation must still be written) and is reported in the
      // slice/superseded logs, and it's the exact set revertSlice reverts if a write throws — including the
      // in-flight conversation whose blocks are half-rewritten. The skip-paths above (empty / healthy live
      // capture / healthy other owner) return before this line, so they never enter `written`.
      catalogChanged.add(session.id);
      // 'off': an export writes each conversation once, so a prefix probe would buy nothing here — and
      // it would add a subrequest per conversation that estimateWriteSubrequests (and the slice arithmetic
      // built on it) would have to carry for every archive.
      spent += await writeSession(session, file, env, written, pricingSessions, 'off');
      file.readyGenerations.set(session.id, written.get(session.id) ?? file.readyGenerations.get(session.id) ?? null);
      // Cut once the query budget is spent — but only AFTER writing this conversation, so a single
      // over-budget conversation still makes progress alone rather than looping forever.
      if (spent + sessionCatalogSyncSubrequests(env, catalogChanged.size) >= EXPORT_QUERY_BUDGET) {
        idx++;
        break;
      }
    }
    await syncChangedCatalog();
  } catch (e) {
    // A transient D1 throw mid-slice. Revert THIS invocation's writes (the in-flight conversation + this
    // slice) and retry the same message at the same offset — NOT a whole-file revert, which would strand
    // earlier slices a same-offset retry never rewrites (round 6 finding 2), and NOT a terminal 'error'.
    await raiseExportRetry(file, env, written, contentHash, e, reservationDelivery);
  }
  const sliceEnd = idx;
  const writesComplete = sliceEnd >= archive.sessions.length;

  // Post-write hash recheck (mirrors the pre-write guard, but covers the window DURING this slice's
  // writes): a re-upload landing after the pre-check but before here changed this row's bytes, so the
  // sessions we just wrote came from the OLD ZIP. Revert EVERY 'ready' row this file owns to 'parsing'
  // (not just this invocation's writes — the write phase may span invocations, so earlier slices' rows are
  // stale over the new bytes too), enqueue NO continuation and do NOT markParsed — the fresh message owns
  // the current bytes and does its own full write + cleanup. Runs on every slice AND every cleanup-phase
  // invocation, so the stale-delete guard below always sees fresh bytes.
  if (contentHash !== undefined) {
    const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1').bind(file.id).first<{ content_hash: string }>();
    if (recheck?.content_hash !== contentHash) {
      await revertOwnedReady(file, env);
      console.log(JSON.stringify({ event: 'parse.export.superseded', file_id: file.id, offset, written: written.size }));
      return spent;
    }
  }

  // Writes not yet complete: re-enqueue the WRITE continuation (offset advanced) and STOP — deliberately
  // WITHOUT markParsed and WITHOUT cleanup. The file stays 'pending' until every conversation is written,
  // so a crash, a dropped continuation, or an over-cap invocation can never leave the file 'parsed' over
  // a partially-written archive (the silent-data-gap guard). Under queue max_concurrency:1 the
  // continuation runs after this message acks, serially.
  if (!writesComplete) {
    // If the continuation can't be enqueued, let the send throw propagate to the wrapper: it reverts THIS
    // slice's writes (not earlier slices — they're valid for the current bytes, and the same-offset retry
    // rewrites this slice and re-sends), forces 'pending', and raises ExportRetry so the message retries.
    // Reverting earlier slices here would strand them, since the retry resumes at THIS offset (round 6
    // finding 2).
    await env.PARSE_QUEUE.send({
      file_id: file.id,
      r2_key: file.r2_key,
      reason,
      content_hash: contentHash,
      offset: sliceEnd,
      ...reservationFields(reservationDelivery),
    });
    console.log(
      JSON.stringify({ event: 'parse.export.slice', file_id: file.id, offset, slice_end: sliceEnd, total: archive.sessions.length, written: written.size }),
    );
    return spent;
  }

  // ── CLEANUP PHASE (budgeted + resumable, FLIP-EARLY / SEND-LATE) ─────────────────────────────────
  // Every conversation is written; now reconcile the sessions this file used to own but the archive no
  // longer contains (dropped / now-empty conversations). This is the DELETE side of the same cap the
  // write phase guards: a valid replacement archive that dropped hundreds of conversations issues one
  // delete-batch SUBREQUEST per stale session, which — done unbounded, AFTER markParsed as the old code
  // did — re-hits the ~1000-subrequest/invocation cap over an already-'parsed' file, silently leaving
  // stale sessions half-deleted. So cleanup runs as budgeted chunks (sharing THIS invocation's remaining
  // subrequest budget) over a deterministic session_id cursor, and markParsed happens ONLY once cleanup
  // fully drains. Invariant: parse_state='parsed' ⇒ every conversation written AND stale cleanup done.
  //
  // The hash recheck just above guards each cleanup invocation, so we only ever delete against bytes we
  // still own — this replaces the old "markParsed FIRST" ordering while keeping its protection (a stale
  // parse can't delete a conversation the current bytes still contain, because its recheck returns early).
  //
  // Sibling recovery is FLIP-EARLY / SEND-LATE (round 11), made explicit in durable state (round 12). Kicking
  // overlapping archives has two jobs with OPPOSITE ordering needs: the RESERVATION (durable 'reserved' state)
  // must precede the first delete so a dropped conversation always has a home to be re-claimed from; the
  // recovery MESSAGE must follow the LAST delete, because a recover parse that runs while our stale rows are
  // still owned+present would see them as healthy other-owner rows, skip them, and complete its one recovery
  // pass without re-claiming the sessions we then delete. The old flip+send-together kick violated this across
  // a multi-page fan-out (page-1 recover messages sat ahead of the cleanup continuation). So: (1) SCAN for the
  // first stale session — a clean re-parse that dropped nothing never advances past scan and never touches a
  // sibling; (2) on the first stale, RESERVE — flip every 'parsed' sibling to 'reserved' (paged by files.id,
  // hash-pinned, NO send), completing fully before any delete; a 'reserved' row is a durable reservation that
  // is its OWN marker (files/check treats it non-terminal and re-enqueues it as 'upload', SAFE because the
  // mtime guard gap-fills under every reason); (3) DELETE the stale sessions; (4) once cleanup drains and the
  // file is marked 'parsed', SEND-LATE — best-effort recover messages to exactly the 'reserved' siblings. No
  // send in the flip loop ⇒ no compensation/hash-recheck machinery.
  //
  // Two regimes per stale session:
  //  - archive.skipped === 0 (every row parsed): a GENUINE deletion — delete its derived rows + session
  //    row (matching delete+reinsert reparse semantics; raw R2 untouched). A well-formed empty array
  //    clears everything this file owned; the invalid case already returned above.
  //  - archive.skipped > 0 (a row was malformed / id renamed away): we can't match an id-less skipped row
  //    back to a prior session, so we must NOT delete (round-12's no-destructive-delete stance). Flip it
  //    to index_state='error' instead (rows kept for discoverability; state honestly says the canonical
  //    can't serve it).
  //
  // The keep-set is the WHOLE archive's non-empty conversations, not this invocation's `written` slice:
  // owned sessions include conversations written by EARLIER slices, so keying off `written` would wrongly
  // delete them. "Owned by this file AND not a non-empty conversation in the archive" is exactly stale.
  const keep = new Set(archive.sessions.filter((s) => s.turns.length > 0).map((s) => s.id));
  const CLEANUP_PAGE = 200;

  // Per-cleanup-invocation superseded recheck: a re-upload of OUR file moved its bytes on, so the sessions
  // we're about to reserve-for / delete came from the OLD ZIP. Stop, revert our 'ready' rows to 'parsing'
  // (a pure cleanup pass wrote nothing → no-op), and let the fresh parse own the whole archive.
  const supersededDuringCleanup = async (phaseLabel: string, at: string | number): Promise<boolean> => {
    if (contentHash === undefined) return false;
    const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1').bind(file.id).first<{ content_hash: string }>();
    if (recheck?.content_hash === contentHash) return false;
    await revertOwnedReady(file, env);
    console.log(JSON.stringify({ event: 'parse.export.superseded', file_id: file.id, phase: phaseLabel, at }));
    return true;
  };

  const phase: NonNullable<ParseMessage['cleanup_phase']> = cleanupPhase ?? 'scan';
  let reserved = phase === 'delete';
  // Exact number of sibling reservations this cleanup expects to own. Propagating the count lets a resumed
  // invocation detect a partially healed prefix; a boolean only detected the all-rows-lost case.
  let expectedReservations = reservationCount;

  // Round 15 (3608955877): a resumed cleanup (reserve/delete continuation) REFRESHES its reservations on entry
  // so a slow-but-live window (queue backlog can stretch it past STALE_RESERVATION_MS) is never healed out from
  // under it. If fewer rows refresh than the continuation expects, a heal reclaimed part of the prefix
  // mid-flight: do NOT delete (that would strand the healed siblings' shared sessions). Revert our 'ready'
  // rows and enqueue a plain parse, which re-reserves from a clean slate instead of retrying the stale cursor.
  if (phase === 'reserve' || phase === 'delete') {
    const refreshed = await refreshOwnedReservations(file, env);
    spent += 1;
    if (refreshed < expectedReservations) {
      await releaseOwnedReservations(file, env);
      spent += 1;
      await revertOwnedReady(file, env);
      try {
        await env.PARSE_QUEUE.send({ file_id: file.id, r2_key: file.r2_key, reason, content_hash: contentHash, ...reservationFields(reservationDelivery) });
      } catch {
        await forcePending(file, env, contentHash, reservationDelivery);
        throw new ExportRetry('cleanup lost-reservation restart send failed');
      }
      console.log(
        JSON.stringify({
          event: 'parse.export.reservations_healed_away',
          file_id: file.id,
          phase,
          expected: expectedReservations,
          refreshed,
        }),
      );
      return spent;
    }
    expectedReservations = refreshed;
  }

  // Resume a reservation that overflowed a prior invocation's budget ('reserve' continuation): finish
  // flipping the remaining siblings BEFORE any delete, then fall through to the delete sub-phase at the
  // carried cleanup cursor.
  if (phase === 'reserve') {
    const r = await reserveSiblings(file, env, contentHash, kickCursor ?? 0, spent);
    spent += r.spent;
    expectedReservations += r.reserved;
    if (r.superseded) return spent;
    if (!r.complete) {
      await sendCleanupContinuation(
        file,
        env,
        reason,
        contentHash,
        archive.sessions.length,
        'reserve',
        cleanupCursor ?? '',
        r.kickCursor,
        expectedReservations,
        'reserve',
        reservationDelivery,
      );
      console.log(JSON.stringify({ event: 'parse.export.reserve', file_id: file.id, kick_cursor: r.kickCursor, done: false }));
      return spent;
    }
    reserved = true; // reservation complete → delete at the carried cursor
  }

  // ── SCAN / DELETE loop ───────────────────────────────────────────────────────────────────────────
  // In the 'scan' phase (first cleanup entry) `reserved` is false, so the FIRST stale session triggers the
  // reservation — inline when it fits the remaining budget, else handed to a 'reserve' continuation — BEFORE
  // any delete. This is the round-6-finding-4 ordering in durable-'reserved'-state form: no session is
  // deleted until every overlapping sibling is at least 'reserved'. A clean re-parse (no stale) never reaches
  // the reserve branch, so it never touches a sibling.
  const cleanupGuardSql = ` AND canonical_file_id = ?2
    AND EXISTS (SELECT 1 FROM files WHERE id = ?2 AND content_hash = ?3)
    AND ?4 IS (SELECT generation FROM session_rollup_state WHERE session_id = ?1)`;
  const bindCleanup = (stmt: D1PreparedStatement, sessionId: string): D1PreparedStatement =>
    stmt.bind(sessionId, file.id, contentHash ?? file.content_hash, file.readyGenerations.get(sessionId) ?? null);
  let cursor = phase === 'scan' ? '' : cleanupCursor ?? '';
  const recovered = new Set<string>();
  let cleanupComplete = false;
  while (spent < EXPORT_QUERY_BUDGET) {
    const page = await env.DB.prepare(
      'SELECT session_id FROM sessions WHERE canonical_file_id = ?1 AND session_id > ?2 ORDER BY session_id ASC LIMIT ?3',
    )
      .bind(file.id, cursor, CLEANUP_PAGE)
      .all<{ session_id: string }>();
    spent += 1; // the page query
    if (page.results.length === 0) {
      cleanupComplete = true;
      break;
    }
    if (await supersededDuringCleanup(reserved ? 'cleanup-delete' : 'cleanup-scan', cursor)) return spent;
    let budgetHit = false;
    for (const { session_id } of page.results) {
      if (spent + sessionCatalogSyncSubrequests(env, catalogChanged.size) >= EXPORT_QUERY_BUDGET) {
        budgetHit = true;
        break;
      }
      if (keep.has(session_id)) {
        cursor = session_id; // advance past a KEPT row (decided)
        continue;
      }
      // First STALE session: RESERVE every overlapping sibling ('parsed' → 'reserved') before deleting.
      if (!reserved) {
        // Serialize per store (round 14): if another cleanup already owns the store's reserve→delete→send-late
        // window, DEFER before touching anything and stop. Only reached once we HAVE a stale row to delete, so
        // a clean re-parse never defers; an unchanged recover parse has an empty delete set and never reaches
        // here either, so it drains the reserved set rather than deadlocking on it (no livelock).
        const contended = await anotherCleanupHoldsStore(file, env);
        spent += 1;
        if (contended) {
          // Re-enqueue as a PLAIN re-parse (no offset/cleanup_phase), NOT a cleanup continuation: the retry
          // re-runs the idempotent write phase and re-enters cleanup from scratch, re-checking contention. A
          // plain message carries no resume cursor, so it can't form a self-referential cleanup-continuation
          // loop — the store frees within a few invocations under max_concurrency:1 (the reserving cleanup's
          // own messages run ahead of this re-enqueue), and the retry proceeds then. Nothing was mutated here.
          try {
            await env.PARSE_QUEUE.send({ file_id: file.id, r2_key: file.r2_key, reason, content_hash: contentHash, ...reservationFields(reservationDelivery) });
          } catch {
            await forcePending(file, env, contentHash, reservationDelivery);
            throw new ExportRetry('cleanup contention defer re-enqueue send failed');
          }
          console.log(JSON.stringify({ event: 'parse.export.cleanup_deferred', file_id: file.id, cursor }));
          return spent;
        }
        const r = await reserveSiblings(file, env, contentHash, 0, spent);
        spent += r.spent;
        expectedReservations += r.reserved;
        if (r.superseded) return spent;
        if (!r.complete) {
          // Reservation overflowed the budget → hand off to a 'reserve' continuation that resumes deletes
          // HERE (cursor still at the last kept row before this stale one). NOTHING is deleted yet.
          await sendCleanupContinuation(
            file,
            env,
            reason,
            contentHash,
            archive.sessions.length,
            'reserve',
            cursor,
            r.kickCursor,
            expectedReservations,
            'reserve',
            reservationDelivery,
          );
          console.log(JSON.stringify({ event: 'parse.export.reserve', file_id: file.id, kick_cursor: r.kickCursor, cursor, done: false }));
          return spent;
        }
        reserved = true;
        if (spent >= EXPORT_QUERY_BUDGET) {
          budgetHit = true; // reservation consumed the budget → continue deletes on a 'delete' continuation
          break;
        }
      }
      cursor = session_id; // advance past a reconciled row (decided)
      if (archive.skipped === 0) {
        spent += await clearSessionDerived(session_id, file, env, true, false, contentHash ?? file.content_hash, written);
      } else {
        await bindCleanup(env.DB.prepare(`UPDATE sessions SET index_state = 'error' WHERE session_id = ?1${cleanupGuardSql}`), session_id).run();
        spent += 1;
      }
      catalogChanged.add(session_id);
      recovered.add(session_id);
    }
    if (budgetHit) break;
    if (page.results.length < CLEANUP_PAGE) {
      cleanupComplete = true; // drained the last (short) page within budget
      break;
    }
  }
  await syncChangedCatalog();

  // Cleanup exhausted the budget with rows still to scan/delete: re-enqueue a continuation preserving the
  // phase (still 'scan' if no stale has been found yet, else 'delete') and STOP — still WITHOUT markParsed,
  // so the file stays 'pending' until cleanup drains.
  if (!cleanupComplete) {
    await sendCleanupContinuation(
      file,
      env,
      reason,
      contentHash,
      archive.sessions.length,
      reserved ? 'delete' : 'scan',
      cursor,
      undefined,
      expectedReservations,
      reserved ? 'delete' : 'scan',
      reservationDelivery,
    );
    console.log(JSON.stringify({ event: 'parse.export.cleanup', file_id: file.id, cursor, phase: reserved ? 'delete' : 'scan', recovered: recovered.size, done: false }));
    return spent;
  }

  // Cleanup fully drained → NOW mark 'parsed', guarded. markParsed's `UPDATE ... WHERE content_hash = ?`
  // is atomic: a re-upload that changed this row's bytes since the last recheck makes updated=false, so
  // we flip whatever this invocation wrote back to 'parsing' (a pure cleanup pass wrote nothing → no-op)
  // and let the fresh parse own the current bytes end to end.
  const { updated } = await markParsed(file.id, env, 'parsed', file.size, null, contentHash);
  if (!updated) {
    await revertOwnedReady(file, env);
    return spent;
  }

  // SEND-LATE: every delete has committed and the file is terminal 'parsed', so no recover parse can now
  // see a still-owned stale row. Best-effort enqueue recover messages for the siblings this cleanup reserved
  // ('reserved' state — round 12). Run UNCONDITIONALLY, not gated on THIS invocation's `recovered` set
  // (3608692127): when stale cleanup spans continuations, the delivery that deletes the last stale session
  // may stop on budget before seeing the empty page, so the NEXT delivery reaches here with recovered.size 0
  // even though earlier deliveries reserved siblings — the 'reserved' SELECT (1 subrequest, empty when
  // there's nothing) fans them out regardless.
  //
  // Recheck OUR hash immediately before the sends (3608692134): a re-upload in the post-markParsed window
  // means the fresh message owns the file and will run its OWN cleanup + reserve + fan-out, so skip ours. The
  // irreducible residual (bytes change AFTER this recheck) is self-healing: a stale recover claiming a
  // just-deleted session holds it only until the fresh upload parse runs (the every-reason mtime rule lets
  // the newer archive re-claim), and a dropped fresh parse is healed by files/check — never terminal staleness.
  let hashStillOurs = true;
  if (contentHash !== undefined) {
    const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1').bind(file.id).first<{ content_hash: string }>();
    spent += 1;
    hashStillOurs = recheck?.content_hash === contentHash;
    if (!hashStillOurs) console.log(JSON.stringify({ event: 'parse.export.send_late_skipped', file_id: file.id, reason: 'hash_changed' }));
  }
  if (hashStillOurs) spent += await fanOutRecover(file, env, reason, contentHash, spent);

  console.log(
    JSON.stringify({
      event: 'parse.export',
      file_id: file.id,
      harness: archive.harness,
      conversations: archive.sessions.length,
      written: written.size,
      recovered: recovered.size,
      skipped: archive.skipped,
    }),
  );
  return spent;
}

/** Enqueue a cleanup-phase continuation, or — if the send throws — force the file back to 'pending'
 * (hash-guarded, so a fresher re-upload isn't clobbered) and raise ExportRetry so the consumer skips
 * markError and just retries this idempotent phase. The archive is FULLY written, so its 'ready' sessions
 * stay valid; unlike a WRITE throw we do NOT revert them. Even if retries exhaust to the DLQ the file rests
 * 'pending' (visible to the pipeline-stuck alert), never terminal 'error' with unreconciled stale rows. */
async function sendCleanupContinuation(
  file: FileRow,
  env: Env,
  reason: ParseMessage['reason'],
  contentHash: string | undefined,
  offset: number,
  cleanupPhase: NonNullable<ParseMessage['cleanup_phase']>,
  cleanupCursor: string,
  kickCursor: number | undefined,
  reservationCount: number,
  label: string,
  reservationDelivery: ReservationDelivery,
): Promise<void> {
  try {
    await env.PARSE_QUEUE.send({
      file_id: file.id,
      r2_key: file.r2_key,
      reason,
      content_hash: contentHash,
      offset,
      cleanup_phase: cleanupPhase,
      cleanup_cursor: cleanupCursor,
      kick_cursor: kickCursor,
      reservation_count: reservationCount,
      ...reservationFields(reservationDelivery),
    });
  } catch {
    await forcePending(file, env, contentHash, reservationDelivery);
    console.log(JSON.stringify({ event: 'parse.export.cleanup_send_failed', file_id: file.id, phase: label, cursor: cleanupCursor }));
    throw new ExportRetry(`cleanup ${label} continuation send failed`);
  }
}

/** One-subrequest guard for the per-store cleanup serialization (round 14): does ANOTHER store sibling carry
 * a FRESH reservation? If so, a different cleanup owns the store's reserve → delete → send-late window, and
 * this cleanup (which has stale rows to delete, or a corrupt-file fan-out to run) must defer BEFORE any
 * mutation rather than reserve concurrently — concurrent reservations would let one cleanup's store-wide
 * send-late fire the other's rows early and cross-contaminate the 'reserved' set. Exclude both reservations
 * OWNED by this cleanup and the current row itself: an owner-tagged sibling delivery still carries the previous
 * cleanup's reserved_by until it finishes, and must not mistake itself for contention (3609611900). Stale
 * reservations (a crashed cleanup) fall past the reserved_at cutoff and never wedge the store. */
async function anotherCleanupHoldsStore(file: FileRow, env: Env): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS held FROM files WHERE store = ?1 AND id != ?2 AND reserved_by != ?2 AND parse_state = 'reserved' AND reserved_at IS NOT NULL AND reserved_at > ?3 LIMIT 1",
  )
    .bind(file.store, file.id, reservationCutoffIso())
    .first<{ held: number }>();
  return row !== null;
}

/** Drop every surviving reservation from a cleanup whose expected prefix was partially healed. Restarting
 * with a plain message then begins from an actually empty ownership set, so its reservation_count is exact.
 * Upload reservations become pending and recover reservations become parsed, so reserveSiblings reconstructs
 * the same intent on the next pass; either state is independently healable if the restart message is lost.
 * Incrementing the generation makes already-selected owner-tagged deliveries unusable after the release. One
 * set-based UPDATE keeps this bounded regardless of sibling count. */
async function releaseOwnedReservations(file: FileRow, env: Env): Promise<number> {
  const res = await env.DB.prepare(
    "UPDATE files SET parse_state = CASE reserved_reason WHEN 'upload' THEN 'pending' ELSE 'parsed' END, reserved_at = NULL, reserved_by = NULL, reserved_reason = NULL, reservation_generation = reservation_generation + 1 WHERE store = ?1 AND reserved_by = ?2 AND parse_state = 'reserved'",
  )
    .bind(file.store, file.id)
    .run();
  return res.meta?.changes ?? 0;
}

/** RESERVE pass: flip every 'parsed' sibling archive to 'reserved' — a DURABLE recovery reservation that is
 * its own explicit marker (round 12) — paged by files.id so pages advance independent of parse_state (a
 * sibling healed back to 'parsed' behind the cursor can't re-trigger a re-flip → no livelock). NO queue send
 * here; the owner-tagged deliveries go out later, keyed off exactly the 'reserved' state,
 * after every delete commits (see sendRecoverToReservedSiblings). The flip is hash-PINNED to the bytes read
 * (round 10): a sibling re-uploaded between the SELECT and the UPDATE has a new hash and is no longer
 * 'parsed', so the guarded UPDATE no-ops and never buries fresh upload bytes as a stale reservation. Returns
 * the subrequest cost, whether every sibling is now reserved, the advanced id cursor, and whether OUR file
 * was superseded mid-pass (a re-upload changed its bytes → reverted our 'ready' rows, caller must stop). */
async function reserveSiblings(
  file: ExportFileRow,
  env: Env,
  contentHash: string | undefined,
  kickCursor: number,
  spentSoFar: number,
): Promise<{ spent: number; complete: boolean; kickCursor: number; superseded: boolean; reserved: number }> {
  let spent = 0;
  let kc = kickCursor;
  let reserved = 0; // rows actually flipped to 'reserved' this call (batch changes; hash-pinned no-ops excluded)
  while (spentSoFar + spent < EXPORT_QUERY_BUDGET) {
    if (contentHash !== undefined) {
      const recheck = await env.DB.prepare('SELECT content_hash FROM files WHERE id = ?1').bind(file.id).first<{ content_hash: string }>();
      spent += 1;
      if (recheck?.content_hash !== contentHash) {
        await revertOwnedReady(file, env);
        console.log(JSON.stringify({ event: 'parse.export.superseded', file_id: file.id, phase: 'cleanup-reserve', at: kc }));
        return { spent, complete: false, kickCursor: kc, superseded: true, reserved };
      }
    }
    // Reserve BOTH 'parsed' AND 'pending' siblings (round 15, 3608955874). A sibling still 'pending' from an
    // upload/files-check heal has a queued parse message that could complete mid-window, land 'parsed' BEHIND
    // kickCursor, and escape both this reservation and the send-late set while the delete removes its shared
    // session. Selecting 'pending' too keeps the pager from advancing past an unreserved sibling. INVARIANT
    // this upholds: no sibling with id ≤ kickCursor is left in a parseable state that isn't 'reserved'. The
    // consume-time guard in parseOne is the other half — it no-ops the pending sibling's now-redundant queued
    // message once we've reserved it (the reserve flip races that message; the guard makes the flip safe).
    const sibs = await env.DB.prepare(
      "SELECT id, content_hash FROM files WHERE store = ?1 AND id != ?2 AND id > ?3 AND parse_state IN ('parsed','pending') ORDER BY id ASC LIMIT ?4",
    )
      .bind(file.store, file.id, kc, EXPORT_KICK_PAGE)
      .all<{ id: number; content_hash: string }>();
    spent += 1;
    if (sibs.results.length === 0) return { spent, complete: true, kickCursor: kc, superseded: false, reserved };
    for (let i = 0; i < sibs.results.length; i += FLIP_BATCH_CHUNK) {
      const chunk = sibs.results.slice(i, i + FLIP_BATCH_CHUNK);
      const batchRes = await env.DB.batch(
        chunk.map((s) =>
          env.DB
            // reserved_at stamps this reservation's owner-window and reserved_by stamps its OWNER = this cleanup's
            // file.id (round 14): fresh ⇒ a live cleanup owns it, so OTHER cleanups defer and the heal paths skip
            // it; stale ⇒ abandoned, heals normally. Owner-tagging lets a retry of THIS cleanup exclude its own
            // reservations (anotherCleanupHoldsStore) and lets send-late target exactly the rows WE reserved.
            // Both written in the SAME statement as the flip so neither marker can lag the state. Hash-PINNED and
            // state-guarded to 'parsed'/'pending' so a sibling re-uploaded (new hash) or already reserved between
            // the SELECT and here is not clobbered.
            .prepare("UPDATE files SET reserved_reason = CASE parse_state WHEN 'pending' THEN 'upload' ELSE 'recover' END, parse_state = 'reserved', reserved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reserved_by = ?3, reservation_generation = reservation_generation + 1 WHERE id = ?1 AND parse_state IN ('parsed','pending') AND content_hash = ?2")
            .bind(s.id, s.content_hash, file.id),
        ),
      );
      spent += 1;
      reserved += batchRes.reduce((n, r) => n + (r.meta?.changes ?? 0), 0); // count only rows that actually flipped
    }
    kc = sibs.results[sibs.results.length - 1]!.id;
    if (sibs.results.length < EXPORT_KICK_PAGE) return { spent, complete: true, kickCursor: kc, superseded: false, reserved };
  }
  return { spent, complete: false, kickCursor: kc, superseded: false, reserved };
}

/** Refresh THIS cleanup's reservations on continuation entry (round 15, 3608955877). Queue backoff/backlog can
 * legitimately stretch a cleanup's reserve → delete → send-late window past STALE_RESERVATION_MS; without this,
 * the heal paths would treat the still-live reservations as abandoned, strip reserved_by, and the delayed delete
 * would then strand the sibling (send-late only targets rows still reserved_by us). Re-stamping reserved_at on
 * every continuation makes PROGRESS the freshness signal: a live cleanup keeps its window open; a genuinely
 * crashed one stops refreshing and its rows go stale on schedule. The durable generation increments in the
 * same statement so deliveries selected before this refresh cannot consume the renewed reservation. Returns
 * the number of rows still owned. */
async function refreshOwnedReservations(file: FileRow, env: Env): Promise<number> {
  const res = await env.DB.prepare(
    "UPDATE files SET reserved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reservation_generation = reservation_generation + 1 WHERE store = ?1 AND reserved_by = ?2 AND parse_state = 'reserved'",
  )
    .bind(file.store, file.id)
    .run();
  return res.meta?.changes ?? 0;
}

/** SEND-LATE recovery pass: page the siblings THIS cleanup reserved (parse_state = 'reserved' AND
 * reserved_by = our file.id) and enqueue its stored upload/recover intent, best-effort. Runs only AFTER every stale
 * delete has committed, so ordering is guaranteed — a replacement parse can never see one of our stale rows still
 * owned+present.
 *
 * Owner-scoped by reserved_by (round 14, the STRONGER fix for the cross-cleanup send-late race 3608748301):
 * an interleaved cleanup B whose fan-out overlaps ours can NEVER select rows WE reserved, because B's SELECT is
 * pinned to reserved_by = B's id. The per-store serialization already keeps two delete-bearing cleanups from
 * overlapping in the first place; owner-scoping makes the send structurally incapable of firing another
 * cleanup's reservations early even if the windows ever did touch. (reserved_by = ?2 also implies id != file.id
 * — a cleanup never reserves its own row — so the self-exclusion the old id != ?2 gave us is preserved.)
 *
 * SELECTs exactly 'reserved', never a raw 'pending' row (3608692125). A pending row explicitly reserved before
 * deletes carries reserved_reason='upload'; an already-parsed sibling carries 'recover'. This keeps a genuinely
 * newer pending archive's full replacement semantics instead of converting it into gap-fill mode (3609060878).
 * On a successful send the row stays 'reserved' (no extra UPDATE): the consumed owner-tagged parse moves it
 * through parsing → terminal via its own markParsed, and if the message is dropped, files/check
 * re-enqueues 'reserved' as an 'upload' (it's non-terminal) — so leaving it 'reserved' is both cheaper (saves a
 * subrequest per send) and heals identically whether the send landed or not. A duplicate recover from a later
 * cleanup that re-selects a still-'reserved' row is harmless (recover is idempotent under the mtime guard).
 *
 * A FAILED send is charged to the budget too (3608692129) so a queue outage can't spin the pager issuing
 * thousands of failing sends while only the SELECTs advance `spent`; after EXPORT_SEND_FAILURE_LIMIT
 * consecutive failures we abort the fan-out (the 'reserved' rows heal via files/check). Bounded by the
 * invocation budget; any siblings not reached this invocation stay 'reserved' and are healed by files/check
 * (the durable reservation is the safety net). */
async function sendRecoverToReservedSiblings(
  file: FileRow,
  env: Env,
  spentSoFar: number,
  startCursor = 0,
): Promise<{ spent: number; cursor: number; cut: 'done' | 'budget' | 'outage' }> {
  let spent = 0;
  let cursor = startCursor;
  let consecutiveFailures = 0;
  while (spentSoFar + spent < EXPORT_QUERY_BUDGET) {
    const sibs = await env.DB.prepare(
      "SELECT id, r2_key, content_hash, reservation_generation, COALESCE(reserved_reason, 'recover') AS reserved_reason FROM files WHERE store = ?1 AND reserved_by = ?2 AND id > ?3 AND parse_state = 'reserved' AND reserved_at IS NOT NULL ORDER BY id ASC LIMIT ?4",
    )
      .bind(file.store, file.id, cursor, EXPORT_KICK_PAGE)
      .all<{ id: number; r2_key: string; content_hash: string; reservation_generation: number; reserved_reason: string }>();
    spent += 1;
    if (sibs.results.length === 0) return { spent, cursor, cut: 'done' }; // no more reserved siblings — fully drained
    for (const s of sibs.results) {
      if (spentSoFar + spent >= EXPORT_QUERY_BUDGET) return { spent, cursor, cut: 'budget' }; // budget hit mid-page → resume here
      try {
        const reservedReason: ParseMessage['reason'] = s.reserved_reason === 'upload' ? 'upload' : 'recover';
        await env.PARSE_QUEUE.send({
          file_id: s.id,
          r2_key: s.r2_key,
          reason: reservedReason,
          content_hash: s.content_hash,
          reservation_owner: file.id,
          reservation_generation: s.reservation_generation,
        });
        spent += 1;
        consecutiveFailures = 0;
        cursor = s.id; // advance the resume cursor only past a row we actually handled
      } catch (e) {
        spent += 1; // charge the attempted send even though it threw (3608692129)
        consecutiveFailures += 1;
        console.log(JSON.stringify({ event: 'parse.export.recover_send_failed', file_id: file.id, sibling: s.id, error: String(e) }));
        if (consecutiveFailures >= EXPORT_SEND_FAILURE_LIMIT) {
          console.log(JSON.stringify({ event: 'parse.export.recover_fan_out_aborted', file_id: file.id, reason: 'queue_outage', last_sibling: s.id }));
          return { spent, cursor, cut: 'outage' }; // queue outage — the 1h heal is the backstop; do NOT resume-enqueue
        }
      }
    }
    cursor = sibs.results[sibs.results.length - 1]!.id;
    if (sibs.results.length < EXPORT_KICK_PAGE) return { spent, cursor, cut: 'done' };
  }
  return { spent, cursor, cut: 'budget' }; // outer budget cut between pages → resume here
}

/** Run the send-late recover fan-out from `startCursor` and, if it stopped on the invocation BUDGET (not a full
 * drain, not a queue outage), enqueue a 'send-late' continuation to resume it (round 15, 3608955881). The owner
 * is already terminal 'parsed', so a stranded fresh reservation would otherwise wait up to STALE_RESERVATION_MS
 * for a collector files/check; the continuation drains the remainder without re-running cleanup. Best-effort: if
 * the continuation send itself throws, the 1h heal is still the backstop (we don't fail the owner over it). */
async function fanOutRecover(file: FileRow, env: Env, reason: ParseMessage['reason'], contentHash: string | undefined, spentSoFar: number, startCursor = 0): Promise<number> {
  const r = await sendRecoverToReservedSiblings(file, env, spentSoFar, startCursor);
  if (r.cut === 'budget') {
    try {
      await env.PARSE_QUEUE.send({ file_id: file.id, r2_key: file.r2_key, reason, content_hash: contentHash, offset: 0, cleanup_phase: 'send-late', send_cursor: r.cursor });
    } catch (e) {
      console.log(JSON.stringify({ event: 'parse.export.send_late_continuation_failed', file_id: file.id, cursor: r.cursor, error: String(e) }));
    }
  }
  return r.spent;
}

/**
 * Prefer a real copy first — neither 'error' nor 'skipped' (a zero-turn parse: every line
 * malformed or unsupported) wins over an actual 'parsed'/'pending' candidate, only wins if
 * EVERY candidate is error/skipped — otherwise a permanently-failed or empty copy could win
 * canonical selection and get a good duplicate from another machine marked superseded before
 * it's ever parsed. Then lowest machine priority, then largest file, then newest mtime.
 * Returns the preferred file id and its current parse_state — callers must not treat
 * "preferred" as "supersede everyone else" until that file has actually proven it can parse
 * (parse_state = 'parsed').
 */
async function chooseCanonical(sessionId: string, env: Env): Promise<{ id: number; parseState: string } | null> {
  const row = await env.DB.prepare(
    `SELECT f.id, f.parse_state FROM files f JOIN machines m ON m.machine_id = f.machine_id
     WHERE f.session_id = ?1 AND f.parse_state != 'superseded'
     ORDER BY (f.parse_state IN ('error', 'skipped')) ASC, m.priority ASC, f.size DESC, f.mtime DESC, f.id ASC LIMIT 1`,
  )
    .bind(sessionId)
    .first<{ id: number; parse_state: string }>();
  return row ? { id: row.id, parseState: row.parse_state } : null;
}

/**
 * Whether some OTHER candidate already marked 'parsed' for this session outranks `fileId` under
 * the same tie-break order as chooseCanonical (priority ASC, size DESC, mtime DESC, id ASC) —
 * null if none does. Unlike chooseCanonical, this only considers 'parsed' rows: a still-pending
 * row can rank ahead of an already-parsed one under chooseCanonical's ordering even though it
 * hasn't proven anything yet (e.g. A pending at priority 0, B parsed and canonical at priority 1)
 * — a naive "is chooseCanonical's top pick parsed?" check would then miss that B is the best
 * PROVEN copy and let a worse-priority C clobber B anyway.
 *
 * `fileId` is folded into the ranking itself (via UNION with its own row) rather than compared
 * against separately, so this also correctly answers "no" when fileId — though not yet marked
 * parsed — is actually the best copy once you account for it (e.g. better-priority A parsing
 * after worse-priority B already did): A must proceed and supersede B afterward, not supersede
 * itself just because SOME other parsed row happens to exist.
 */
async function chooseBestParsed(sessionId: string, fileId: number, env: Env): Promise<{ id: number } | null> {
  const row = await env.DB.prepare(
    `SELECT id FROM (
       SELECT f.id AS id, m.priority AS priority, f.size AS size, f.mtime AS mtime
       FROM files f JOIN machines m ON m.machine_id = f.machine_id
       WHERE f.session_id = ?1 AND f.parse_state = 'parsed' AND f.id != ?2
       UNION ALL
       SELECT f2.id AS id, m2.priority AS priority, f2.size AS size, f2.mtime AS mtime
       FROM files f2 JOIN machines m2 ON m2.machine_id = f2.machine_id
       WHERE f2.id = ?2
     )
     ORDER BY priority ASC, size DESC, mtime DESC, id ASC LIMIT 1`,
  )
    .bind(sessionId, fileId)
    .first<{ id: number }>();
  return row && row.id !== fileId ? { id: row.id } : null;
}

/**
 * Find another file to re-parse after `excludeFileId` (the session's former canonical) just
 * turned out to be garbage. Unlike chooseCanonical, this DOES consider 'superseded' files —
 * a duplicate that lost to `excludeFileId` while it still looked good is exactly the kind of
 * copy that should get a second chance now. 'error'/'skipped' copies are still excluded; they
 * wouldn't produce anything better.
 */
async function chooseRecoveryCandidate(
  sessionId: string,
  excludeFileId: number,
  env: Env,
): Promise<{ id: number; r2_key: string; content_hash: string } | null> {
  const row = await env.DB.prepare(
    `SELECT f.id, f.r2_key, f.content_hash FROM files f JOIN machines m ON m.machine_id = f.machine_id
     WHERE f.session_id = ?1 AND f.id != ?2 AND f.parse_state NOT IN ('error', 'skipped')
     ORDER BY (f.parse_state = 'superseded') ASC, m.priority ASC, f.size DESC, f.mtime DESC, f.id ASC LIMIT 1`,
  )
    .bind(sessionId, excludeFileId)
    .first<{ id: number; r2_key: string; content_hash: string }>();
  return row ?? null;
}

async function linkSubagentMeta(file: FileRow, env: Env, budget: number): Promise<number> {
  const obj = await env.RAW.get(file.r2_key);
  if (!obj) return 0;
  if (file.store === 'agy' || file.store === 'antigravity') {
    let meta: { conversationId?: unknown; workspaceUris?: unknown };
    try {
      meta = (await obj.json()) as { conversationId?: unknown; workspaceUris?: unknown };
    } catch {
      return 0;
    }
    const parts = file.relpath.split('/');
    const parentId = parts[1]?.toLowerCase();
    const fileChildId = parts[4]?.replace(/\.json$/, '').toLowerCase();
    const childId =
      typeof meta.conversationId === 'string' && meta.conversationId.length > 0
        ? meta.conversationId.toLowerCase()
        : fileChildId;
    if (!parentId || !childId || parentId === childId) return 0;
    const rawUri = Array.isArray(meta.workspaceUris) && typeof meta.workspaceUris[0] === 'string'
      ? meta.workspaceUris[0]
      : undefined;
    const cwd = rawUri ? workspaceUriToPath(rawUri) ?? null : null;
    const projectName = deriveProjectName(cwd, null);
    const updated = await env.DB.prepare(
      `UPDATE sessions
          SET parent_session_id = COALESCE(parent_session_id, ?2),
              is_sidechain = 1,
              cwd = COALESCE(cwd, ?3),
              project_name = COALESCE(project_name, ?4)
        WHERE session_id = ?1`,
    )
      .bind(childId, parentId, cwd, projectName)
      .run();
    return 1 + ((updated.meta.changes ?? 0) > 0 ? await syncCommittedCatalog(env, [childId], Math.max(0, budget - 1)) : 0);
  }
  let meta: { toolUseId?: string; agentType?: string };
  try {
    meta = (await obj.json()) as { toolUseId?: string; agentType?: string };
  } catch {
    // Malformed meta is non-fatal; D1 failures must retry rather than be swallowed.
    return 0;
  }
  const agentId = file.relpath.split('/').pop()?.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
  if (agentId && meta.toolUseId) {
    // No-op if the transcript has not created its main session metadata yet.
    const updated = await env.DB.prepare('UPDATE sessions SET parent_tool_use_id = ?2 WHERE session_id = ?1')
      .bind(agentId, meta.toolUseId).run();
    return 1 + ((updated.meta.changes ?? 0) > 0 ? await syncCommittedCatalog(env, [agentId], Math.max(0, budget - 1)) : 0);
  }
  return 0;
}

async function readAntigravitySubagentMeta(
  machineId: string,
  store: string,
  parentSessionId: string,
  childSessionId: string,
  env: Env,
): Promise<{ cwd?: string } | null> {
  const metaKey = `raw/${machineId}/${store}/brain/${parentSessionId}/.system_generated/subagents/${childSessionId}.json`;
  const obj = await env.RAW.get(metaKey);
  if (!obj) return null;
  try {
    const meta = (await obj.json()) as { workspaceUris?: unknown };
    const rawUri = Array.isArray(meta.workspaceUris) && typeof meta.workspaceUris[0] === 'string'
      ? meta.workspaceUris[0]
      : undefined;
    const cwd = rawUri ? workspaceUriToPath(rawUri) : undefined;
    return cwd ? { cwd } : null;
  } catch {
    return null;
  }
}

// UTF-8 bytes per JSON payload bound to one statement; D1 caps a single value at 2 MB.
const WORKSPACE_PAYLOAD_BYTES = 1_000_000;
const utf8 = new TextEncoder();

/** Split items into JSON array strings of at most `maxBytes` UTF-8 bytes each (an oversized item goes alone). */
function* jsonArrayPayloads(items: readonly unknown[], maxBytes: number): Generator<string> {
  let chunk: string[] = [];
  let bytes = 2;
  for (const item of items) {
    const json = JSON.stringify(item);
    const size = utf8.encode(json).length + 1;
    if (chunk.length > 0 && bytes + size > maxBytes) {
      yield `[${chunk.join(',')}]`;
      chunk = [];
      bytes = 2;
    }
    chunk.push(json);
    bytes += size;
  }
  if (chunk.length > 0) yield `[${chunk.join(',')}]`;
}

/**
 * Persist the workspace each conversation ran in (from an Antigravity CLI history.jsonl) and move
 * this machine's top-level sessions listed there to it. The table outlives the log, so a later
 * transcript parse finds its workspace in one indexed read whatever the upload order, and a truncated
 * history never forgets one. Each payload's upsert and session move commit together in one batch
 * (one subrequest per payload, normally one in total) and only touch the conversations in this log;
 * only changed rows are written. Returns the sessions moved so the caller syncs their catalog rows.
 */
async function recordAntigravityWorkspaces(
  file: FileRow,
  workspaces: ReadonlyMap<string, string>,
  env: Env,
): Promise<{ spent: number; movedSessionIds: string[] }> {
  const entries = [...workspaces].map(([conversationId, cwd]) => [conversationId, cwd, deriveProjectName(cwd, null)]);
  let spent = 0;
  const movedSessionIds: string[] = [];
  for (const payload of jsonArrayPayloads(entries, WORKSPACE_PAYLOAD_BYTES)) {
    const [, moved] = await env.DB.batch<{ session_id: string }>([
      env.DB.prepare(
        `INSERT INTO agy_workspaces (machine_id, store, conversation_id, cwd, project_name)
         SELECT ?1, ?2, json_extract(e.value, '$[0]'), json_extract(e.value, '$[1]'), json_extract(e.value, '$[2]')
           FROM json_each(?3) e WHERE true
         ON CONFLICT (machine_id, store, conversation_id) DO UPDATE SET
           cwd = excluded.cwd, project_name = excluded.project_name
         WHERE agy_workspaces.cwd IS NOT excluded.cwd OR agy_workspaces.project_name IS NOT excluded.project_name`,
      ).bind(file.machine_id, file.store, payload),
      env.DB.prepare(
        `UPDATE sessions SET cwd = json_extract(e.value, '$[1]'), project_name = json_extract(e.value, '$[2]')
           FROM json_each(?3) e
          WHERE sessions.session_id = json_extract(e.value, '$[0]')
            AND sessions.machine_id = ?1 AND sessions.harness = ?2 AND sessions.is_sidechain = 0
            AND (sessions.cwd IS NOT json_extract(e.value, '$[1]')
              OR sessions.project_name IS NOT json_extract(e.value, '$[2]'))
          RETURNING session_id`,
      ).bind(file.machine_id, file.store, payload),
    ]);
    spent += 1;
    movedSessionIds.push(...(moved?.results ?? []).map((row) => row.session_id));
  }
  console.log(JSON.stringify({
    event: 'parse.agy_workspaces',
    file_id: file.id,
    machine: file.machine_id,
    store: file.store,
    conversations: workspaces.size,
    sessions_moved: movedSessionIds.length,
  }));
  return { spent, movedSessionIds };
}

/** Read the .meta.json sibling of a subagent transcript's r2_key (agent-X.jsonl -> agent-X.meta.json), if present. */
async function readSiblingMeta(r2Key: string, env: Env): Promise<{ toolUseId?: string; agentType?: string } | null> {
  if (!r2Key.endsWith('.jsonl')) return null;
  const metaKey = `${r2Key.slice(0, -'.jsonl'.length)}.meta.json`;
  const obj = await env.RAW.get(metaKey);
  if (!obj) return null;
  try {
    return (await obj.json()) as { toolUseId?: string; agentType?: string };
  } catch {
    return null;
  }
}

/**
 * When `requireContentHash` is given, the UPDATE only applies if the row's content_hash still
 * matches — otherwise a re-upload changed the row's content while THIS message's parse was
 * reading the OLD R2 body, and writing 'parsed'/'error'/'skipped' now would describe content
 * that's no longer there. `updated: false` tells the caller to leave everything else alone; the
 * newer upload already enqueued its own fresh parse for the current bytes. Omitting
 * `requireContentHash` keeps the unconditional legacy behavior (messages enqueued before this
 * field existed, or call sites where matching content isn't the point, e.g. subagent-meta links).
 */
async function markParsed(
  fileId: number,
  env: Env,
  state: string,
  parsedSize?: number,
  parseError?: string | null,
  requireContentHash?: string,
  requireIndex?: { sessionId: string; generation: string },
): Promise<{ updated: boolean }> {
  const guarded = requireContentHash !== undefined;
  // Clear the reservation tuple as the row leaves 'reserved': its owner-tagged recover/upload parse ends here,
  // and clearing the owner, timestamp, and reason together stops it from
  // blocking new cleanups (contention probe) or being claimed by a stale send-late owner. A no-op for the common
  // case (already NULL).
  const sql = `UPDATE files SET parse_state = ?2, parsed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), parsed_size = ?3, parse_error = ?4, reserved_at = NULL, reserved_by = NULL, reserved_reason = NULL
     WHERE id = ?1${guarded ? ' AND content_hash = ?5' : ''}${requireIndex
       ? ` AND EXISTS (SELECT 1 FROM sessions s JOIN session_rollup_state st USING (session_id)
           WHERE s.session_id = ?6 AND st.generation = ?7 AND s.canonical_file_id = ?1 AND s.index_state = 'ready')`
       : ''}`;
  const params: unknown[] = [fileId, state, parsedSize ?? null, parseError ?? null];
  if (guarded || requireIndex) params.push(requireContentHash ?? null);
  if (requireIndex) params.push(requireIndex.sessionId, requireIndex.generation);
  const result = await env.DB.prepare(sql).bind(...params).run();
  return { updated: (!guarded && !requireIndex) || (result.meta?.changes ?? 0) > 0 };
}

/** Revert every 'ready' session this file is canonical for back to index_state='parsing', in ONE
 * subrequest. Used only on the SUPERSEDE paths — a re-upload changed the bytes (post-write recheck,
 * cleanup-page recheck) or markParsed lost the row to a fresher upload. There, a DIFFERENT message (the
 * fresh upload, offset 0) owns the current bytes and rewrites every conversation, so reverting the whole
 * file (all slices, across invocations) is correct: the old-byte rows are stale and must not stay
 * searchable in the gap. NOT used on transient-throw paths — those retry the SAME message at the SAME
 * offset, which never rewrites earlier slices, so reverting them would strand valid rows (see revertSlice
 * / raiseExportRetry, round 6 finding 2). */
async function revertOwnedReady(file: ExportFileRow, env: Env): Promise<void> {
  // The snapshot includes previous export slices. A competing writer replaces its generation,
  // so this old delivery cannot knock the newer complete index back to parsing.
  // Separate values avoid a corpus-sized JSON bind overflowing D1's per-value limit.
  const statements = [...file.readyGenerations].map(([sessionId, generation]) =>
    env.DB.prepare(`UPDATE sessions SET index_state = 'parsing'
      WHERE session_id = ?1 AND canonical_file_id = ?2 AND index_state = 'ready'
        AND ?3 IS (SELECT generation FROM session_rollup_state WHERE session_id = ?1)`)
      .bind(sessionId, file.id, generation));
  if (statements.length > 0) await env.DB.batch(statements);
}

/** Revert ONLY the sessions THIS invocation wrote (its `written` set) back to 'parsing', batched (chunks
 * of 90) to stay within the subrequest budget. Used on transient-throw paths, where the SAME message
 * retries at the SAME offset and rewrites exactly this invocation's slice — so earlier slices (valid for
 * the current bytes, not in `written`, not rewritten by the retry) must be left 'ready'. */
async function revertSlice(written: WrittenSessions, env: Env): Promise<void> {
  if (written.size === 0) return;
  const stmts = [...written].map(([id, generation]) => env.DB.prepare(`UPDATE sessions SET index_state = 'parsing'
    WHERE session_id = ?1 AND EXISTS (SELECT 1 FROM session_rollup_state WHERE session_id = ?1 AND generation = ?2)`)
    .bind(id, generation));
  for (const chunk of chunkArr(stmts, 90)) await env.DB.batch(chunk);
}

/** Restore the retryable state (hash-guarded when the message carries a hash, so a concurrent fresh upload
 * that already moved the row on is not clobbered). Ordinary parses return to pending. An exact owner-tagged
 * delivery remains reserved with its ownership tuple intact; changing it to pending would expose it to a
 * competing cleanup/files-check before the retry fills the sessions its owner deleted (3609651689). */
async function forcePending(
  file: FileRow,
  env: Env,
  contentHash: string | undefined,
  reservationDelivery: ReservationDelivery = null,
): Promise<void> {
  if (reservationDelivery !== null) {
    const hashGuard = contentHash !== undefined ? ' AND content_hash = ?2' : '';
    const ownerPosition = contentHash !== undefined ? 3 : 2;
    await env.DB.prepare(
      `UPDATE files SET parse_state = 'reserved' WHERE id = ?1${hashGuard} AND parse_state = 'reserved'
       AND reserved_by = ?${ownerPosition} AND reservation_generation = ?${ownerPosition + 1}`,
    )
      .bind(...(contentHash !== undefined
        ? [file.id, contentHash, reservationDelivery.owner, reservationDelivery.generation]
        : [file.id, reservationDelivery.owner, reservationDelivery.generation]))
      .run();
    return;
  }
  await env.DB.prepare(`UPDATE files SET parse_state = 'pending' WHERE id = ?1${contentHash !== undefined ? ' AND content_hash = ?2' : ''}`)
    .bind(...(contentHash !== undefined ? [file.id, contentHash] : [file.id]))
    .run();
}

/** Handle a transient (retryable) throw out of an export parse: revert THIS invocation's writes, restore the
 * file's retryable pending/reserved state, and raise the ExportRetry sentinel so the consumer retries the same idempotent message
 * rather than marking a session_id-NULL archive terminal 'error' with stranded 'ready' rows. Never reverts
 * earlier slices (revertSlice is per-invocation) — a same-offset retry rewrites only this slice.
 *
 * BOTH rollbacks are best-effort (round 7 finding 2): a second D1 failure or subrequest-cap hit inside
 * revertSlice/forcePending must NOT escape as a non-sentinel error, or the generic consumer catch would mark
 * this session_id-NULL archive terminal 'error' with its rows stranded — the exact outcome the sentinel
 * exists to prevent. Neither swallowed failure strands anything: a failed revertSlice leaves this slice's
 * rows 'ready', but the same-offset retry rewrites them idempotently; a failed forcePending leaves the file
 * non-terminal ('parsing'), which files/check re-enqueues, and the sentinel already retries this message.
 * Both converge on a clean reparse. So we log each failure and ALWAYS raise ExportRetry. */
async function raiseExportRetry(
  file: FileRow,
  env: Env,
  written: WrittenSessions,
  contentHash: string | undefined,
  e: unknown,
  reservationDelivery: ReservationDelivery,
): Promise<never> {
  try {
    await revertSlice(written, env);
  } catch (revertErr) {
    console.log(JSON.stringify({ event: 'parse.export.revert_failed', file_id: file.id, error: String(revertErr) }));
  }
  try {
    await forcePending(file, env, contentHash, reservationDelivery);
  } catch (pendingErr) {
    console.log(JSON.stringify({ event: 'parse.export.force_pending_failed', file_id: file.id, error: String(pendingErr) }));
  }
  console.log(JSON.stringify({ event: 'parse.export.transient', file_id: file.id, error: String(e) }));
  throw new ExportRetry(String(e));
}

/** A lost fence changes no block/FTS rows. Check it in the same transaction as each page. */
async function fencedIndexBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
  sessionId: string,
  version: number,
): Promise<D1Result[]> {
  const results = await db.batch([
    ...statements,
    db.prepare('SELECT version FROM index_write_versions WHERE session_id = ?1 AND version = ?2')
      .bind(sessionId, version),
  ]);
  if (results.at(-1)?.results.length !== 1) throw new IndexWriteSupersededError(`index_write_superseded:${sessionId}`);
  return results;
}

/** Keep the main row until shard cleanup commits, making a crash rediscoverable by the same cursor.
 * Main generation and monotonic shard fence prevent an older cleanup deleting a newer write. */
async function clearSessionDerived(
  sessionId: string,
  file: FileRow,
  env: Env,
  removeSession: boolean,
  clearStars: boolean,
  contentHash: string,
  written: WrittenSessions,
): Promise<number> {
  const db = env.DB;
  const { db: indexDb, subrequests: verifySubrequests } = await assertShardLayoutFor(env, sessionId);
  const generation = crypto.randomUUID();
  written.set(sessionId, generation);
  const sourceGuard = 'canonical_file_id = ?2 AND EXISTS (SELECT 1 FROM files WHERE id = ?2 AND content_hash = ?3)';
  const started = await db.batch([
    db.prepare(`UPDATE sessions SET index_state = '${removeSession ? 'parsing' : 'error'}'
      ${removeSession ? '' : ', title = NULL, first_interaction_title = NULL, block_count = 0'} WHERE session_id = ?1 AND ${sourceGuard}`)
      .bind(sessionId, file.id, contentHash),
    db.prepare(`INSERT INTO session_rollup_state (session_id, generation, eligible)
      SELECT ?1, ?4, 0 WHERE EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND ${sourceGuard})`)
      .bind(sessionId, file.id, contentHash, generation),
    db.prepare('SELECT version FROM session_catalog_versions WHERE session_id = ?1').bind(sessionId),
  ]);
  if ((started[1]?.meta.changes ?? 0) === 0) return 1 + verifySubrequests;
  const captured = started[2]?.results[0] as { version: number } | undefined;
  if (!captured || !Number.isSafeInteger(captured.version)) throw new Error(`missing_index_write_version:${sessionId}`);
  const version = captured.version;
  await claimIndexWrite(indexDb, sessionId, version);
  await fencedIndexBatch(indexDb, [
    indexDb.prepare(`INSERT INTO blocks_fts (blocks_fts, rowid, text)
      SELECT 'delete', id, text FROM blocks
      WHERE session_id = ?1 AND text IS NOT NULL AND ${indexWriteFence(1, 2)}`)
      .bind(sessionId, version),
    indexDb.prepare(`DELETE FROM blocks WHERE session_id = ?1 AND ${indexWriteFence(1, 2)}`)
      .bind(sessionId, version),
  ], sessionId, version);
  const fence = await indexDb.prepare('SELECT version FROM index_write_versions WHERE session_id = ?1 AND version = ?2')
    .bind(sessionId, version).first<{ version: number }>();
  if (!fence) throw new IndexWriteSupersededError(`index_write_superseded:${sessionId}`);
  const guard = `${mainWriteGuard(1, 2, 3, 4)}
    AND EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND canonical_file_id = ?3)`;
  const committed = [
    db.prepare(`DELETE FROM usage WHERE session_id = ?1 AND ${guard}`)
      .bind(sessionId, generation, file.id, contentHash),
  ];
  if (removeSession) {
    committed.push(db.prepare(`DELETE FROM sessions WHERE session_id = ?1 AND ${guard}`)
      .bind(sessionId, generation, file.id, contentHash));
  } else {
    if (clearStars) {
      committed.push(db.prepare(`DELETE FROM starred_turns WHERE session_id = ?1 AND ${guard}`)
        .bind(sessionId, generation, file.id, contentHash));
    }
    committed.push(
      refreshSessionCostStatement(db, [sessionId]),
      db.prepare(`DELETE FROM session_rollup_state WHERE session_id = ?1 AND ${guard}`)
        .bind(sessionId, generation, file.id, contentHash),
    );
  }
  await db.batch(committed);
  return 5 + verifySubrequests;
}

/** Replace a session's index rows atomically-enough: FTS delete → blocks delete → reinsert → FTS
 * rebuild from blocks. Returns the number of D1 SUBREQUESTS it issued (one per db.batch / .first / .run
 * call) so the export slicer can budget by the ACTUAL per-invocation limit.
 *
 * COUNTING MODEL — the ~1000/invocation cap counts SUBREQUESTS, not SQL statements: a `db.batch([...])`
 * of any size is ONE subrequest (a single round trip). Positive control (measured 2026-07-18, prod
 * `sessions-index`): a claude-code session (id shape aaaaaaaa-…) with 7,686 blocks — ≈7,692 STATEMENTS
 * but only ≈89 batches/SUBREQUESTS — existed fully after ONE legacy writeSession invocation;
 * that is impossible under a 1,000-STATEMENT cap, so the statement-cap model is falsified. Corroboration:
 * the original export under-produced at ~245 conversations (~5 subrequests each ≈ 1,000), and PR #14's
 * 1101 was fixed by BATCHING unbatched per-object writes (fewer subrequests). Sharded writes now
 * also invalidate main, claim/check the shard fence, and keep usage batches on main;
 * the bounded export estimator and this function both count those round trips. */
async function writeSession(
  s: NormalizedSession,
  file: FileRow,
  env: Env,
  written: WrittenSessions,
  pricingSessions: Set<string>,
  retention: 'prefix' | 'off' = 'prefix',
): Promise<number> {
  const db = env.DB;
  const { db: indexDb, subrequests: verifySubrequests } = await assertShardLayoutFor(env, s.id);
  // Main invalidation precedes every shard mutation. The generation guards usage/publication;
  // the captured main catalog version fences even an older in-flight shard writer.
  const rollupGeneration = crypto.randomUUID();
  written.set(s.id, rollupGeneration);

  const pending = buildBlockRows(s);
  const pendingUsage = buildUsageRows(s);
  const probes = retention === 'off' || pending.length === 0 ? 0 : 2;

  // Everything from the first divergent block onward is rewritten; everything before it is left in
  // place. `retained.count === 0` reproduces the original unconditional full rewrite exactly (`id > 0`
  // matches every row of the session, `turn_index >= 0` every usage row), so the fallback is not a
  // second code path to keep correct — it is this one with an empty prefix.
  const mainClearRes = await db.batch([
    // A first parse superseded at this exact boundary still needs an honest pending row for
    // its live single-session source. Never derive an export id from changed archive bytes,
    // nor reset any existing newer session under a stale source revision.
    db.prepare(`INSERT INTO sessions (session_id, harness, machine_id, canonical_file_id, index_state)
      SELECT ?1, ?2, ?3, ?4, 'parsing' FROM files source
      WHERE source.id = ?4 AND (source.content_hash = ?5
        OR (source.session_id = ?1 AND source.parse_state IN ('pending', 'reserved')
          AND NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1)))
      ON CONFLICT (session_id) DO UPDATE SET index_state = 'parsing'
        WHERE EXISTS (SELECT 1 FROM files WHERE id = ?4 AND content_hash = ?5)`)
      .bind(s.id, s.harness, file.machine_id, file.id, file.content_hash),
    db.prepare(`DELETE FROM session_rollup_state WHERE session_id = ?1
      AND EXISTS (SELECT 1 FROM files WHERE id = ?2 AND content_hash = ?3)`)
      .bind(s.id, file.id, file.content_hash),
    db.prepare(`INSERT INTO session_rollup_state (session_id, generation, eligible)
      SELECT ?1, ?2, 0 WHERE EXISTS (SELECT 1 FROM files WHERE id = ?3 AND content_hash = ?4)`)
      .bind(s.id, rollupGeneration, file.id, file.content_hash),
    db.prepare('SELECT version FROM session_catalog_versions WHERE session_id = ?1').bind(s.id),
  ]);
  if ((mainClearRes[2]?.meta.changes ?? 0) === 0) throw new IndexWriteSupersededError(`index_source_superseded:${s.id}`);
  const captured = mainClearRes.at(-1)?.results[0] as { version: number } | undefined;
  if (!captured || !Number.isSafeInteger(captured.version)) throw new Error(`missing_index_write_version:${s.id}`);
  const writeVersion = captured.version;
  await claimIndexWrite(indexDb, s.id, writeVersion);
  // Probe after claiming: an older writer can no longer change this retained prefix.
  // A newer writer is caught by guarded shard batches and the final main generation.
  const retained = probes === 0 ? NOTHING_RETAINED : await retainablePrefix(s, file, pending, indexDb, db);
  const usageClear = usageDeletes(db, s.id, retained, pendingUsage, rollupGeneration, file);
  const usageClearRes = usageClear.length > 0 ? await db.batch(usageClear) : [];
  const clearRes = await fencedIndexBatch(indexDb, [
    indexDb.prepare(`INSERT INTO blocks_fts (blocks_fts, rowid, text)
      SELECT 'delete', id, text FROM blocks
      WHERE session_id = ?1 AND text IS NOT NULL AND id > ?2 AND ${indexWriteFence(1, 3)}`)
      .bind(s.id, retained.lastId, writeVersion),
    indexDb.prepare(`DELETE FROM blocks WHERE session_id = ?1 AND id > ?2 AND ${indexWriteFence(1, 3)}`)
      .bind(s.id, retained.lastId, writeVersion),
  ], s.id, writeVersion);
  // How many blocks this write removed — with a retained prefix that is the divergent tail, not the
  // whole session. `null` when nothing counted them: the export path skips the probe (to keep its
  // subrequest estimate exact) and a session above the probe's cap is only read as far as the cap.
  //
  // The count comes from the probe rather than from the DELETE's own `meta.changes`, because that
  // field is not a row count for this table: once `blocks` carries a partial index whose predicate
  // reads `text` (migration 0032), D1 reports more changes than the statement removed. Measured
  // 2026-09-16 against miniflare's D1 — deleting exactly one row of a six-block session reported
  // `changes: 5`, while a before/after COUNT confirmed five rows survived, and the same index
  // shaped as `WHERE btype = 'tool_use'` (no `text` term) reported the correct 1. Reporting `null`
  // beats reporting a number that is wrong by an unknown factor.
  const priorBlocks = retained.deletedTail;
  // Classification needs only WHETHER a row was deleted, which survives the inflation: an inflated
  // count is still 0 when the DELETE matched nothing (verified on an initial write, which reports 0
  // with the index in place). So it reads `changes` even where the exact count is unavailable.
  const deletedAnyBlock = (clearRes[1]?.meta?.changes ?? 0) > 0;
  // Usage deletes count too when deciding whether the session already existed: a transcript of
  // usage-only turns (codex retains those) has usage rows and NO blocks, so keying off blocks alone
  // would label every one of its re-parses 'initial'.
  // The usage deletes are a variable-length tail of the batch (chunked under the parameter cap).
  const priorUsage = usageClearRes.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);

  const insertBlock = indexDb.prepare(
    `INSERT INTO blocks (id, session_id, file_id, turn_index, block_index, role, btype, tool_name, ts, byte_start, byte_len, truncated, text, on_main_path, row_hash, media_byte_start, media_byte_len, media_type)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18
     WHERE ${indexWriteFence(2, 19)}`,
  );
  const insertUsage = db.prepare(
    // `priced_version` is written explicitly as 0 rather than left to the column DEFAULT. On a
    // database that applied migration 0019 as it now stands the two are identical -- the column is
    // NOT NULL DEFAULT 0 and this changes nothing. It matters on one that applied the earlier
    // draft, where the column is nullable with no default: there, omitting it inserts NULL, and
    // the pricing pass selects with `priced_version < ?`, which NULL never satisfies. Every new row
    // would be silently invisible to pricing forever. 0020 repairs the rows that exist; this is
    // what stops new ones being created in the same state, without making production pay for a
    // 776k-row table rebuild to add a constraint it already has.
    `INSERT INTO usage (session_id, turn_index, ts, model, service_tier, input_tokens, output_tokens, reasoning_tokens,
                        cache_creation_5m_tokens, cache_creation_1h_tokens, cache_read_tokens, cache_basis,
                        inference_geo, request_id, priced_version)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0
     WHERE ${mainWriteGuard(1, 15, 16, 17)}
     ON CONFLICT (session_id, turn_index) DO UPDATE SET
       ts = excluded.ts, model = excluded.model, service_tier = excluded.service_tier,
       input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
       reasoning_tokens = excluded.reasoning_tokens,
       cache_creation_5m_tokens = excluded.cache_creation_5m_tokens,
       cache_creation_1h_tokens = excluded.cache_creation_1h_tokens,
       cache_read_tokens = excluded.cache_read_tokens, cache_basis = excluded.cache_basis,
       inference_geo = excluded.inference_geo, request_id = excluded.request_id,
       -- A re-parse that CHANGED this turn invalidates its stored cost, and nothing else would
       -- notice. The row is already at the current pricing version, so the pass -- which selects
       -- on priced_version being BELOW the current one -- would skip it forever and it would keep
       -- serving the cost of the token counts it used to have. Wrong money, permanently, no symptom.
       --
       -- The costs are cleared rather than left in place because a stale cost is worse than a
       -- missing one: NULL reads as unpriced and is flagged as such on the page, whereas the old
       -- number is indistinguishable from a current one. The end-of-batch pricing pass re-prices it
       -- moments later in the same invocation.
       priced_version = 0, priced_at = NULL, usd = NULL, usd_input = NULL, usd_output = NULL,
       usd_cache_read = NULL, usd_cache_write_5m = NULL, usd_cache_write_1h = NULL`,
  );

  // Only the divergent tail is written. Token totals still come from EVERY turn — they land on the
  // session row, which is rewritten whole regardless of how many blocks were retained.
  const totals = { in: 0, out: 0, reasoning: 0, cached: 0 };
  for (const turn of s.turns) {
    const u = turn.usage;
    if (!u) continue;
    totals.in += u.inputTokens ?? 0;
    totals.out += u.outputTokens ?? 0;
    totals.reasoning += u.reasoningTokens ?? 0;
    totals.cached += u.cacheReadTokens ?? 0;
  }

  const blockCount = pending.length;
  const newBlocks = pending.slice(retained.count);
  const firstBlockId = newBlocks.length > 0 ? await reserveBlockIds(indexDb, newBlocks.length) : 0;
  const blockStmts: D1PreparedStatement[] = newBlocks.map((b, index) =>
    insertBlock.bind(
      firstBlockId + index,
      s.id,
      file.id,
      b.turnIndex,
      b.blockIndex,
      b.role,
      b.btype,
      b.toolName,
      b.ts,
      b.byteStart,
      b.byteLen,
      b.truncated,
      b.text,
      b.onMainPath,
      b.rowHash,
      b.mediaByteStart,
      b.mediaByteLen,
      b.mediaType,
      writeVersion,
    ),
  );
  // Usage is diffed per turn, independently of the block prefix: the codex parser attaches a late
  // `token_count` to the PRECEDING assistant turn, so a re-upload can change an earlier turn's tokens
  // while every block stays byte-identical. Deriving the usage boundary from the retained blocks would
  // silently keep that stale row. When the probe did not run (export), every row is rewritten as before.
  const usageStmts: D1PreparedStatement[] = [];
  for (const u of pendingUsage) {
    const stored = retained.usage?.get(u.turnIndex);
    if (stored && sameUsage(stored, u)) continue;
    usageStmts.push(
      insertUsage.bind(
        s.id,
        u.turnIndex,
        u.ts,
        u.model,
        u.serviceTier,
        u.inputTokens,
        u.outputTokens,
        u.reasoningTokens,
        u.cacheCreation5mTokens,
        u.cacheCreation1hTokens,
        u.cacheReadTokens,
        u.cacheBasis,
        u.inferenceGeo,
        u.requestId,
        rollupGeneration,
        file.id,
        file.content_hash,
      ),
    );
  }

  // Billed write cost of this one session write, split by phase. D1 meters ROWS WRITTEN, and every
  // row here is written several times over (base table + the blocks_fts shadow tables), so a rewrite
  // of an already-indexed session is far from free. `prior_blocks`/`prior_usage` are the rows this
  // write DELETED — deliberately not described as redundant: on an edited or replaced transcript
  // those rows genuinely had to go, and distinguishing the two needs a block-identity comparison
  // this event does not do. The event exists because rows_written is otherwise observable only as an
  // account-wide daily total in the GraphQL analytics API, which cannot attribute cost to a session,
  // a harness, or a re-parse.
  //
  // Emitted on the failure path too (`outcome: 'failed'`, then the error propagates): the clear batch
  // and any completed insert chunks have ALREADY been billed by the time a later chunk throws, and the
  // queue retries the whole write — so dropping the event exactly when writes are being repeated
  // would blind the attribution precisely where spend is worst.
  // Each chunk of block inserts carries the FTS insert for EXACTLY those rows, in the same batch.
  // db.batch is a transaction (verified: a failing statement rolls the whole batch back), so this makes
  // "committed implies indexed" an invariant of every batch.
  //
  // Retaining a prefix is what makes that invariant necessary. A write that dies between a committed
  // chunk and a single trailing FTS insert leaves blocks the index never saw; those blocks match the
  // next parse exactly, so it would RETAIN them, and nothing would ever index them — silently
  // unsearchable content in a session marked ready. The unconditional rewrite this replaced healed that
  // on every retry, so the hazard arrives with retention rather than predating it.
  //
  // Detecting the state afterwards is not an option: `EXISTS (SELECT 1 FROM blocks_fts WHERE rowid = ?)`
  // returns 1 for a never-indexed row (verified against real D1), because a rowid lookup on an
  // external-content table is answered from the content table, not the index.
  //
  // Reserved ids identify exactly each inserted chunk, including legacy retained prefixes.
  const blockChunks: D1PreparedStatement[][] = chunkArr(blockStmts, 90).map((chunk, i) => [
    ...chunk,
    indexDb.prepare(`INSERT INTO blocks_fts (rowid, text)
      SELECT id, text FROM blocks WHERE session_id = ?1 AND text IS NOT NULL
        AND id >= ?2 AND id < ?3 AND ${indexWriteFence(1, 4)}`)
      .bind(s.id, firstBlockId + i * 90, firstBlockId + i * 90 + chunk.length, writeVersion),
  ]);
  const usageChunks = chunkArr(usageStmts, 90);

  let insertRows = 0;
  let finalizeRows = 0;
  // Counted as D1 round trips are ATTEMPTED, not planned: on the failure path the event must describe
  // the work that actually ran, and a large session throwing on its first chunk would otherwise report
  // dozens of batches it never reached. The prefix probe (when it ran) and the clear batch are the ones
  // already spent by the time we get here.
  let batchesRun = 3 + verifySubrequests + probes + (usageClear.length > 0 ? 1 : 0) + (newBlocks.length > 0 ? 1 : 0);
  const emitWriteCost = (outcome: 'ok' | 'failed') =>
    console.log(
      JSON.stringify({
        event: 'hub.d1.write_cost',
        session: s.id,
        file_id: file.id,
        harness: s.harness,
        outcome,
        write_kind: classifyWrite(retained.count, deletedAnyBlock, priorUsage),
        blocks: blockCount,
        retained_blocks: retained.count,
        appended_blocks: blockCount - retained.count,
        prior_blocks: priorBlocks,
        prior_usage: priorUsage,
        rows_written: sumRowsWritten(mainClearRes) + sumRowsWritten(usageClearRes) + sumRowsWritten(clearRes) + insertRows + finalizeRows,
        rows_written_clear: sumRowsWritten(mainClearRes) + sumRowsWritten(usageClearRes) + sumRowsWritten(clearRes),
        rows_written_insert: insertRows,
        rows_written_finalize: finalizeRows,
        batches: batchesRun,
      }),
    );

  try {
    return await runWrite();
  } catch (e) {
    emitWriteCost('failed');
    throw e;
  }

  /** The billed half of the write, in one scope so the catch above can report what it already paid
   * for. Declared (not inlined) purely to keep that try block one statement deep. */
  async function runWrite(): Promise<number> {
    for (const chunk of blockChunks) {
      batchesRun++;
      insertRows += sumRowsWritten(await fencedIndexBatch(indexDb, chunk, s.id, writeVersion));
    }
    for (const chunk of usageChunks) {
      batchesRun++;
      const results = await db.batch(chunk);
      insertRows += sumRowsWritten(results);
      // Guarded writes can match nothing after supersession; planned statements and `written`
      // track attempts, not changes. Retained identical usage has no statements at all. Record
      // successful chunks immediately so even a later failure keeps this scope exact.
      if (results.some((result) => (result.meta?.changes ?? 0) > 0)) pricingSessions.add(s.id);
    }

    const machineOs = (
      await db
        .prepare('SELECT os FROM machines WHERE machine_id = ?1')
        .bind(file.machine_id)
        .first<{ os: string }>()
    )?.os;
    batchesRun++;
    const fence = await indexDb.prepare(`SELECT version FROM index_write_versions
      WHERE session_id = ?1 AND version = ?2`).bind(s.id, writeVersion).first<{ version: number }>();
    batchesRun++;
    if (!fence) throw new IndexWriteSupersededError(`index_write_superseded:${s.id}`);

    // Derive the first-interaction title from the same blocks just written (block_index == bi, the
    // per-turn insert order above), so the listing queries read a stored column instead of an
    // inlined per-query SQL derivation.
    const titleBlocks: TitleBlock[] = [];
    for (const turn of s.turns) {
      for (let bi = 0; bi < turn.blocks.length; bi++) {
        titleBlocks.push({
          turnIndex: turn.index,
          blockIndex: bi,
          role: turn.role,
          btype: turn.blocks[bi]!.type,
          text: turn.blocks[bi]!.text ?? null,
          onMainPath: turn.onMainPath,
        });
      }
    }
    const firstInteractionTitle = computeFirstInteractionTitle(titleBlocks);

    const keys = new Map<string, string>();
    for (const turn of s.turns) {
      if (turn.compaction || turn.blocks.length === 0) continue;
      const primary = turnKeyOf(turn);
      keys.set(primary, primary);
      keys.set(turnFallbackKeyOf(turn), primary);
    }
    const encodedKeys = JSON.stringify(Object.fromEntries(keys));
    const starReconciliation = [
      db.prepare(
        `INSERT OR IGNORE INTO starred_turns (session_id, turn_key, starred_at)
         SELECT st.session_id, mapping.value, st.starred_at
         FROM starred_turns st
         JOIN json_each(?2) mapping ON mapping.key = st.turn_key
         WHERE st.session_id = ?1
           AND st.turn_key != mapping.value
           AND ${mainWriteGuard(1, 5, 3, 4)}`,
      ).bind(s.id, encodedKeys, file.id, file.content_hash, rollupGeneration),
    ];
    const sourceComplete =
      s.stats.parseErrorLines === 0 && (s.stats.skippedLineTypes['oversized-line'] ?? 0) === 0;
    if (sourceComplete) {
      starReconciliation.push(
        db.prepare(
          `DELETE FROM starred_turns
           WHERE session_id = ?1
             AND ${mainWriteGuard(1, 5, 3, 4)}
             AND NOT EXISTS (
               SELECT 1 FROM json_each(?2) live WHERE live.value = starred_turns.turn_key
             )`,
        ).bind(s.id, encodedKeys, file.id, file.content_hash, rollupGeneration),
      );
    }

    batchesRun++;
    const finalizeRes = await db.batch([
      db
        .prepare(
          `INSERT INTO sessions (session_id, harness, machine_id, os, canonical_file_id, cwd, repo_url, project_name, git_branch, models,
                                 primary_model, title, started_at, ended_at, parent_session_id, parent_tool_use_id, is_sidechain,
                                 turn_count, block_count, tokens_in, tokens_out, tokens_reasoning, tokens_cached,
                                 first_interaction_title, index_state, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, 'ready',
                  strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE ${mainWriteGuard(1, 26, 5, 27)}
           ON CONFLICT (session_id) DO UPDATE SET
             harness = excluded.harness, machine_id = excluded.machine_id, os = excluded.os,
             -- A re-parse that carries no workspace of its own (Antigravity transcripts never do; their
             -- cwd comes from history.jsonl or subagent metadata) keeps the one already recorded.
             canonical_file_id = excluded.canonical_file_id, cwd = COALESCE(excluded.cwd, sessions.cwd),
             repo_url = excluded.repo_url,
             project_name = COALESCE(excluded.project_name, CASE WHEN excluded.cwd IS NULL THEN sessions.project_name END),
             git_branch = excluded.git_branch, models = excluded.models, primary_model = excluded.primary_model,
             first_interaction_title = excluded.first_interaction_title,
             title = COALESCE(excluded.title, sessions.title), started_at = excluded.started_at, ended_at = excluded.ended_at,
             parent_session_id = CASE ?25
               WHEN 'none' THEN NULL
               WHEN 'linked' THEN excluded.parent_session_id
               ELSE COALESCE(excluded.parent_session_id, sessions.parent_session_id)
             END,
             -- 'none' is an explicit parser result; 'unknown' preserves metadata from another source.
             -- A linked parser result supplies the current parent directly.
             -- excluded wins when non-null: a transcript reparse reads the CURRENT sibling meta live
             -- (readSiblingMeta above), so a corrected .meta.json shows up here as a fresh, non-null
             -- excluded.parent_tool_use_id and must overwrite the stale stored value. Only fall back
             -- to the stored value when THIS write has no metadata of its own to offer (excluded is
             -- NULL) — e.g. a transcript reparse whose sibling meta hasn't landed (or was deleted),
             -- where linkSubagentMeta's own targeted UPDATE remains the source of truth instead.
             parent_tool_use_id = COALESCE(excluded.parent_tool_use_id, sessions.parent_tool_use_id),
             is_sidechain = excluded.is_sidechain, turn_count = excluded.turn_count, block_count = excluded.block_count,
             tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out,
             tokens_reasoning = excluded.tokens_reasoning, tokens_cached = excluded.tokens_cached,
             index_state = 'ready', updated_at = excluded.updated_at`,
        )
        .bind(
          s.id,
          s.harness,
          file.machine_id,
          machineOs ?? null,
          file.id,
          s.cwd ?? null,
          s.repoUrl ?? null,
          deriveProjectName(s.cwd, s.repoUrl),
          s.gitBranch ?? null,
          JSON.stringify(s.models),
          s.primaryModel ?? null,
          s.title ?? null,
          s.startedAt ?? null,
          s.endedAt ?? null,
          s.parentSessionId ?? null,
          s.parentToolUseId ?? null,
          s.isSidechain ? 1 : 0,
          s.turns.length,
          blockCount,
          totals.in,
          totals.out,
          totals.reasoning,
          totals.cached,
          firstInteractionTitle,
          s.parentSessionLink ?? 'unknown',
          rollupGeneration,
          file.content_hash,
        ),
      ...starReconciliation,
      db.prepare(`UPDATE session_rollup_state SET eligible = 1
        WHERE session_id = ?1 AND generation = ?2
          AND EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1 AND index_state = 'ready')
          AND EXISTS (SELECT 1 FROM files WHERE id = ?3 AND content_hash = ?4)`)
        .bind(s.id, rollupGeneration, file.id, file.content_hash),
      // Recompute `sessions.cost_*` from the usage rows this write just settled. LAST in this batch,
      // deliberately: the sessions row must exist for the UPDATE to hit (the upsert above creates it
      // on first index), and every usage delete/insert already landed in the batches before this
      // one, so the subqueries see the session's final shape. Batching it with the upsert rather
      // than issuing it afterwards is what stops a re-indexed session from ever being readable with
      // the subtotal of its previous shape — the two writes commit together or not at all — and it
      // costs zero extra subrequests, only one extra row write in `rows_written_finalize`.
      refreshSessionCostStatement(db, [s.id]),
    ]);

    finalizeRows = sumRowsWritten(finalizeRes);
    if ((finalizeRes[0]?.meta.changes ?? 0) === 0) throw new IndexWriteSupersededError(`index_source_superseded:${s.id}`);
    emitWriteCost('ok');

    // Count both stores, the allocator/fence, and any immediate catalog propagation. Each
    // transactional batch is one D1 call regardless of its number of SQL statements.
    return batchesRun;
  }
}

/** What this write did to an existing session, as one state rather than a pile of flags:
 * `initial` nothing was there, `append` the stored rows all survived and only new ones were added,
 * `partial` a divergent tail was rewritten behind a retained prefix, `rewrite` nothing was retained.
 *
 * Blocks arrive as a flag rather than a count so that the state stays derivable where the exact
 * number of deleted blocks is not (see `prior_blocks` at the call site). */
function classifyWrite(retainedCount: number, deletedAnyBlock: boolean, deletedUsage: number): string {
  if (retainedCount === 0 && !deletedAnyBlock && deletedUsage === 0) return 'initial';
  if (retainedCount === 0) return 'rewrite';
  if (!deletedAnyBlock) return 'append';
  return 'partial';
}

/** One row destined for `blocks`, flattened out of the turn/block nesting so it can be compared
 * position-by-position against what is already stored. */
interface PendingBlock {
  turnIndex: number;
  blockIndex: number;
  role: string | null;
  btype: string;
  toolName: string | null;
  ts: string | null;
  byteStart: number | null;
  byteLen: number | null;
  truncated: number;
  text: string | null;
  onMainPath: number;
  mediaByteStart: number | null;
  mediaByteLen: number | null;
  mediaType: string | null;
  /** Fingerprint of every field above that `sameBlock` does not compare directly. */
  rowHash: number;
}

/** Fill in the fingerprint of a row's non-positional content. Text is hashed with its length so a
 * value cannot be confused with a differently-split neighbour. */
function withHash(row: Omit<PendingBlock, 'rowHash'>): PendingBlock {
  const parts = [
    row.role,
    row.btype,
    row.toolName,
    row.ts,
    row.truncated,
    row.onMainPath,
    row.text === null ? null : row.text.length,
    row.text,
  ];
  // Preserve pre-migration fingerprints for every existing non-media row. Only Codex image
  // rows gain a new fingerprint, so reindex replaces their stale byte ranges without rewriting
  // every other harness's transcript and FTS rows on its next append.
  if (row.mediaByteStart !== null) {
    parts.push(row.mediaByteStart, row.mediaByteLen, row.mediaType);
  }
  return { ...row, rowHash: hashBlockRow(parts) };
}

/** The `blocks` rows a parsed session implies, in insert order. */
function buildBlockRows(s: NormalizedSession): PendingBlock[] {
  const rows: PendingBlock[] = [];
  for (const turn of s.turns) {
    for (let bi = 0; bi < turn.blocks.length; bi++) {
      const b = turn.blocks[bi]!;
      rows.push(
        withHash({
          turnIndex: turn.index,
          blockIndex: bi,
          role: turn.role,
          btype: b.type,
          toolName: b.toolName ?? null,
          ts: turn.ts ?? null,
          byteStart: b.byteStart,
          byteLen: b.byteLen,
          truncated: b.truncated ? 1 : 0,
          text: b.text ?? null,
          onMainPath: turn.onMainPath ? 1 : 0,
          mediaByteStart: b.mediaByteStart ?? null,
          mediaByteLen: b.mediaByteLen ?? null,
          mediaType: b.mediaByteStart === undefined ? null : b.mediaType ?? null,
        }),
      );
    }
    // Blockless compaction markers (codex) still get one text-less 'compaction' row so pagination and byte
    // windows account for the turn — otherwise a divider at a page boundary or after the last content block
    // is silently dropped. text stays NULL, so it never enters FTS; the viewer renders the divider from the
    // parsed turn, not this row.
    if (turn.blocks.length === 0 && turn.compaction && turn.byteStart !== undefined && turn.byteLen !== undefined) {
      rows.push(
        withHash({
          turnIndex: turn.index,
          blockIndex: 0,
          role: turn.role,
          btype: 'compaction',
          toolName: null,
          ts: turn.ts ?? null,
          byteStart: turn.byteStart,
          byteLen: turn.byteLen,
          truncated: 0,
          text: null,
          onMainPath: turn.onMainPath ? 1 : 0,
          mediaByteStart: null,
          mediaByteLen: null,
          mediaType: null,
        }),
      );
    }
  }
  return rows;
}

/** Stored blocks are read whole to find the prefix, so cap what a single probe will pull into memory.
 * The largest session observed in prod is ~7.5k blocks; past this the write falls back to a full
 * rewrite rather than materialising an unbounded result set. */
const PREFIX_PROBE_MAX_BLOCKS = 20_000;

interface RetainedPrefix {
  /** How many leading rows of `pending` are already stored, unchanged. */
  count: number;
  /** Highest `blocks.id` among them: the write deletes `id > lastId` and FTS-inserts `id > lastId`. */
  lastId: number;
  /** How many stored blocks `id > lastId` matches: the exact size of the tail this write deletes.
   * `null` when the probe never ran or its result was capped, so the caller has no count at all. */
  deletedTail: number | null;
  /** Stored usage by turn index, for the independent usage diff. `null` when the probe never ran, in
   * which case the caller clears and rewrites every usage row as it always did. */
  usage: Map<number, StoredUsage> | null;
}

const NOTHING_RETAINED: RetainedPrefix = { count: 0, lastId: 0, deletedTail: null, usage: null };

/** How much of an already-indexed session this write can leave alone.
 *
 * The collector re-uploads a live session file on every scan, so most writes differ from what is
 * stored only by a handful of appended turns — but the writer used to delete and re-insert every
 * block (and every FTS shadow row) to add them, which is the single largest source of billed rows
 * written. This finds the longest leading run of `pending` that matches what is stored, so the
 * caller can rewrite only the tail.
 *
 * Every mismatch — a different canonical file, a parser bump, a retroactively re-parented turn, an
 * edited transcript, out-of-order rowids — returns a shorter prefix (0 in the limit), and a shorter
 * prefix is always SAFE: it just rewrites more, ending at the original full-rewrite behaviour. */
async function retainablePrefix(
  s: NormalizedSession,
  file: FileRow,
  pending: PendingBlock[],
  db: D1Database,
  mainDb: D1Database,
): Promise<RetainedPrefix> {
  const [blocksRes, usageRes] = await Promise.all([
    db
      .prepare(
        `SELECT id, file_id, turn_index, block_index, byte_start, byte_len, row_hash
         FROM blocks WHERE session_id = ?1 ORDER BY turn_index, block_index LIMIT ?2`,
      )
      .bind(s.id, PREFIX_PROBE_MAX_BLOCKS + 1).all<StoredBlock>(),
    mainDb
      .prepare(
        `SELECT turn_index, ts, model, service_tier, input_tokens, output_tokens, reasoning_tokens,
                cache_creation_5m_tokens, cache_creation_1h_tokens, cache_read_tokens, cache_basis,
                inference_geo, request_id
         FROM usage WHERE session_id = ?1`,
      )
      .bind(s.id).all<StoredUsage>(),
  ]);

  // Usage is diffed independently of the blocks, and stays valid even when no block is retained.
  const usage = new Map<number, StoredUsage>();
  for (const row of (usageRes?.results ?? []) as StoredUsage[]) usage.set(row.turn_index, row);

  const stored = (blocksRes?.results ?? []) as StoredBlock[];
  // Capped result: the session has more blocks than were read, so neither the prefix nor the size of
  // the tail can be established from this probe.
  if (stored.length > PREFIX_PROBE_MAX_BLOCKS) return { ...NOTHING_RETAINED, usage };
  if (stored.length === 0) return { ...NOTHING_RETAINED, deletedTail: 0, usage };

  // No write-completeness check is needed here, and none would be sound: a torn write can leave the
  // same number of blocks it started with (all replacement chunks commit, the final batch fails), so
  // counting rows cannot prove a write finished. Instead every batch indexes what it inserts, so any
  // committed block is an indexed block, and a half-finished write leaves a SHORTER but perfectly
  // consistent session — whose blocks match this parse's prefix and whose missing tail is appended here.
  let count = 0;
  let lastId = 0;
  while (count < stored.length && count < pending.length) {
    if (!sameBlock(stored[count]!, pending[count]!, file.id)) break;
    lastId = stored[count]!.id;
    count++;
  }

  // The caller deletes `id > lastId`, so that boundary MUST separate the retained prefix from the
  // rewritten tail: every prefix row at or below it, every later row above it. Counting the rows
  // above the boundary is not enough — ids descending with the transcript, say `[30, 20, 10]`
  // diverging on the third block, put exactly one row above `lastId = 20` and one row after the
  // prefix, so the counts agree while the delete removes retained row 30 and strands divergent row
  // 10, leaving a hole at one position and two rows at another. Ids do ascend for any session
  // written in one pass, but `blocks.id` is just an INTEGER PRIMARY KEY and nothing in the schema
  // promises the two orders agree, so retain nothing rather than assume — a shorter prefix only
  // means rewriting more.
  const partitioned = stored.every((row, i) => (i < count ? row.id <= lastId : row.id > lastId));
  // Nothing retained means `lastId` is 0 and the delete takes the whole session.
  if (count === 0 || !partitioned) {
    return { ...NOTHING_RETAINED, deletedTail: stored.length, usage };
  }
  // Proven by the partition: the rows the delete takes are exactly the ones after the prefix.
  return { count, lastId, deletedTail: stored.length - count, usage };
}

/** The usage rows this write must REMOVE. With a probe, that is only the turns that no longer exist
 * (a shrunken transcript) — unchanged rows are left alone and changed ones are replaced by the upsert.
 * Without one, it is every row of the session, which is what the writer always did.
 *
 * Returns a LIST because D1 binds at most 100 parameters per statement: a transcript that lost 100+
 * usage-bearing turns would otherwise blow the limit and fail the whole clear batch, turning an edited
 * transcript into a parse error instead of a reindex. */
function usageDeletes(db: D1Database, sessionId: string, retained: RetainedPrefix, pending: PendingUsage[], generation: string, file: FileRow): D1PreparedStatement[] {
  const guard = mainWriteGuard(1, 2, 3, 4);
  if (retained.usage === null) return [db.prepare(`DELETE FROM usage WHERE session_id = ?1 AND ${guard}`)
    .bind(sessionId, generation, file.id, file.content_hash)];
  const live = new Set(pending.map((u) => u.turnIndex));
  const gone = [...retained.usage.keys()].filter((t) => !live.has(t));
  // 90 turn indexes + the session id stays under the 100-parameter cap, matching the insert chunk size.
  return chunkArr(gone, 90).map((batch) =>
    db
      .prepare(`DELETE FROM usage WHERE session_id = ?1 AND ${guard} AND turn_index IN (${batch.map(() => '?').join(', ')})`)
      .bind(sessionId, generation, file.id, file.content_hash, ...batch),
  );
}

/** A usage row as stored, for diffing against the parsed turns. */
interface StoredUsage {
  turn_index: number;
  ts: string | null;
  model: string | null;
  service_tier: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_creation_5m_tokens: number | null;
  cache_creation_1h_tokens: number | null;
  cache_read_tokens: number | null;
  cache_basis: CacheBasis | null;
  inference_geo: string | null;
  request_id: string | null;
}

/** Whether a stored usage row already says exactly what this parse says.
 *
 * Usage is compared per turn rather than inferred from the retained block prefix, because usage can
 * change on a turn whose blocks did not: the codex parser attaches a `token_count` event to the
 * PRECEDING assistant turn (see parsers/codex.ts), so appending one to a file updates an earlier
 * turn's tokens while every block stays byte-identical. */
function sameUsage(a: StoredUsage, b: PendingUsage): boolean {
  return (
    a.ts === b.ts &&
    a.model === b.model &&
    a.service_tier === b.serviceTier &&
    a.input_tokens === b.inputTokens &&
    a.output_tokens === b.outputTokens &&
    a.reasoning_tokens === b.reasoningTokens &&
    a.cache_creation_5m_tokens === b.cacheCreation5mTokens &&
    a.cache_creation_1h_tokens === b.cacheCreation1hTokens &&
    a.cache_read_tokens === b.cacheReadTokens &&
    a.cache_basis === b.cacheBasis &&
    a.inference_geo === b.inferenceGeo &&
    a.request_id === b.requestId
  );
}

interface PendingUsage {
  turnIndex: number;
  ts: string | null;
  model: string | null;
  serviceTier: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheCreation5mTokens: number | null;
  cacheCreation1hTokens: number | null;
  cacheReadTokens: number | null;
  cacheBasis: CacheBasis | null;
  inferenceGeo: string | null;
  requestId: string | null;
}

/** The `usage` rows a parsed session implies, one per turn that reported any. */
function buildUsageRows(s: NormalizedSession): PendingUsage[] {
  const rows: PendingUsage[] = [];
  for (const turn of s.turns) {
    const u = turn.usage;
    if (!u) continue;
    rows.push({
      turnIndex: turn.index,
      ts: turn.ts ?? null,
      model: u.model ?? null,
      serviceTier: u.serviceTier ?? null,
      inputTokens: u.inputTokens ?? null,
      outputTokens: u.outputTokens ?? null,
      reasoningTokens: u.reasoningTokens ?? null,
      cacheCreation5mTokens: u.cacheCreation5mTokens ?? null,
      cacheCreation1hTokens: u.cacheCreation1hTokens ?? null,
      cacheReadTokens: u.cacheReadTokens ?? null,
      cacheBasis: cacheBasisForHarness(s.harness),
      inferenceGeo: u.inferenceGeo ?? null,
      requestId: u.requestId ?? null,
    });
  }
  return rows;
}

interface StoredBlock {
  id: number;
  file_id: number;
  turn_index: number;
  block_index: number;
  byte_start: number | null;
  byte_len: number | null;
  row_hash: number;
}

/** Whether a stored row and a freshly parsed one are the same block, of the same file, holding the
 * same content. Position and line offsets are compared directly; everything else — including
 * indexed text and the Codex image's exact byte range/MIME — is folded into `row_hash`, so
 * reindexing rewrites old rows lacking media metadata even when the JSONL bytes did not change. */
function sameBlock(a: StoredBlock, b: PendingBlock, fileId: number): boolean {
  return (
    a.file_id === fileId &&
    a.turn_index === b.turnIndex &&
    a.block_index === b.blockIndex &&
    a.byte_start === b.byteStart &&
    a.byte_len === b.byteLen &&
    a.row_hash === b.rowHash
  );
}

/** 53-bit content fingerprint of a block row: two independently seeded FNV-1a passes over the same
 * string, packed into one integer SQLite stores exactly. Not cryptographic — it defends against
 * accidental collision between two versions of the same block, not against a crafted one — and never
 * returns 0, which is the migration's default for rows written before hashing existed. */
function hashBlockRow(parts: Array<string | number | null>): number {
  const s = parts.map((p) => (p === null ? '\u0000' : String(p))).join('\u0001');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  const packed = h1 * 0x200000 + (h2 >>> 11);
  return packed === 0 ? 1 : packed;
}

/** Billed rows written by one `db.batch()`, summed across its statements. `meta.rows_written` counts
 * every physical row the statement touched — including the blocks_fts shadow tables, which is the
 * point: FTS maintenance is the majority of this database's write bill and is invisible in the
 * statement text. Absent on D1 backends that do not populate it (older miniflare), hence `?? 0`;
 * a zero here means "not reported", not "free". */
function sumRowsWritten(results: D1Result[]): number {
  return results.reduce((total, r) => total + (r.meta?.rows_written ?? 0), 0);
}

function chunkArr<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
