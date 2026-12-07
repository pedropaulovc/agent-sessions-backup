import { type DailyStep, runDailyStep } from './cron/daily-step';
import { runModelPriceSync } from './cron/model-prices';
import { runDailyPricing } from './cron/pricing';
import { pruneOmpQaReports, runDailyPrune, runPrune } from './cron/prune';
import { DAILY_CRON, WATCHDOG_CRON } from './cron/schedule';
import { runScheduledSessionRollup } from './cron/session-rollup';
import { runWatchdog } from './cron/watchdog';
import { consumeParseBatch } from './ingest/consumer';
import { detect } from './ingest/detect';
import { indexDbs } from './index-shards';
import { route } from './router';
import { consumeSessionRollup } from './session-rollup-jobs';
import { drainIndexCatalog } from './session-catalog';

/** True only for mutating HTTP routes that can write to `sessions` or `starred_turns` (the two
 * tables whose triggers append to `session_catalog_outbox`). Skipping catalog reconciliation on
 * heartbeats, non-session file uploads, auth ceremonies, and multipart parts avoids tens of
 * thousands of no-op D1 reads per week. */
function mayMutateSessionCatalog(method: string, url: URL): boolean {
  if (method === 'GET' || method === 'HEAD') return false;
  const path = url.pathname;
  if (
    path === '/api/v1/heartbeat' ||
    path === '/api/v1/files/check' ||
    path === '/omp-qa' ||
    path === '/api/v1/certs/renew' ||
    path === '/api/v1/admin/machines' ||
    path.startsWith('/api/v1/admin/cloudflare-oauth') ||
    path.startsWith('/login') ||
    path === '/logout' ||
    path.startsWith('/grant') ||
    path.startsWith('/oauth/')
  ) {
    return false;
  }
  const fileMatch = path.match(/^\/api\/v1\/files\/([^/]+)\/([^/]+)\/(.+)$/);
  if (fileMatch) {
    const params = url.searchParams;
    // Multipart open/part/abort never touch `sessions`; only complete (`POST ?uploadId`) and plain `PUT` do.
    if (params.has('uploads')) return false;
    if (params.has('uploadId') && method !== 'POST') return false;
    let relpath: string;
    try {
      relpath = decodeURIComponent(fileMatch[3]!);
    } catch {
      return false;
    }
    const det = detect(fileMatch[2]!, relpath, fileMatch[1]!);
    // Known non-session files (e.g. agent output/step artifacts) never touch `sessions`.
    if (det.kind === 'other') return false;
  }
  return true;
}

/** One bounded catalog drain, re-queueing itself while entries remain. Throws on failure; the
 * daily chain runs it directly so a failed drain is a failed step. */
async function drainCatalogBackstop(env: Env): Promise<void> {
  // Leave room for the parse/maintenance work that triggered this backstop.
  const result = await drainIndexCatalog(env, { maxSubrequests: 64 });
  if (result.state === 'pending') await env.ROLLUP_QUEUE.send({ kind: 'index-catalog' });
}

async function reconcileCatalog(env: Env): Promise<void> {
  try {
    await drainCatalogBackstop(env);
  } catch (error) {
    // The durable outbox remains pending; the next request, queue delivery, or cron retries it.
    console.error(JSON.stringify({
      event: 'hub.index_catalog.reconcile_failed',
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

/** The daily D1 maintenance, run one step at a time: running these concurrently (as separate
 * waitUntil promises) overloaded the main D1 once a day. Most valuable first, so a run cut off by
 * the invocation's wall-clock or subrequest limits loses the cheapest work: the price sync precedes
 * pricing because the pass reads the catalog the sync just wrote (a model upstream published TODAY
 * would otherwise stay unpriceable for another full day); the catalog backstop, rollup and the two
 * prunes follow. A step that throws is logged and the next step still runs — runModelPriceSync
 * rethrows after writing its audit row, and a stale catalog is no reason to stop pricing rows whose
 * rates already exist. */
const DAILY_D1_STEPS: ReadonlyArray<DailyStep> = [
  { step: 'model_price_sync', run: runModelPriceSync },
  { step: 'pricing', run: runDailyPricing },
  { step: 'catalog_reconcile', run: drainCatalogBackstop },
  { step: 'session_rollup', run: runScheduledSessionRollup },
  { step: 'cert_prune', run: runDailyPrune },
  { step: 'omp_qa_reports_prune', run: pruneOmpQaReports },
];

/** The staging sweep touches only R2, so it runs alongside the D1 chain instead of queueing in it. */
const STAGING_PRUNE: DailyStep = { step: 'staging_prune', run: runPrune };

async function runDailyD1Maintenance(env: Env): Promise<void> {
  for (const step of DAILY_D1_STEPS) await runDailyStep(env, step);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' || env.INDEX_MODE === 'maintenance') return route(request, env, ctx);
    // Validate shard bindings synchronously (fail closed on misconfiguration) without blocking
    // cold starts on 16 cross-region D1 round trips; individual shards verify lazily on first use.
    indexDbs(env);
    try {
      return await route(request, env, ctx);
    } finally {
      if (mayMutateSessionCatalog(request.method, url)) ctx.waitUntil(reconcileCatalog(env));
    }
  },

  async queue(batch: MessageBatch<HubQueueMessage>, env: Env): Promise<void> {
    if (env.INDEX_MODE === 'maintenance') {
      for (const message of batch.messages) message.retry({ delaySeconds: 60 });
      return;
    }
    indexDbs(env);
    const catalog = batch.messages.find((message) => 'kind' in message.body && message.body.kind === 'index-catalog');
    if (catalog) {
      for (const message of batch.messages) {
        if (message !== catalog) message.retry();
      }
      try {
        const result = await drainIndexCatalog(env);
        if (result.state === 'pending') catalog.retry({ delaySeconds: 1 });
        else catalog.ack();
      } catch (error) {
        console.error(JSON.stringify({
          event: 'hub.index_catalog.delivery_failed',
          error: error instanceof Error ? error.message : String(error),
        }));
        catalog.retry({ delaySeconds: 60 });
      }
      return;
    }
    const rollup = batch.messages.find((message) => 'kind' in message.body && message.body.kind === 'session-rollup');
    if (rollup) {
      // Rollup work shares the queue with catalog reconciliation; each delivery has its own budget.
      for (const message of batch.messages) {
        if (message !== rollup) message.retry();
      }
      try {
        await consumeSessionRollup(rollup as Message<SessionRollupMessage>, env);
      } finally {
        await reconcileCatalog(env);
      }
      return;
    }
    try {
      await consumeParseBatch({ messages: batch.messages as Message<ParseMessage>[] }, env);
    } finally {
      await reconcileCatalog(env);
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (env.INDEX_MODE === 'maintenance') return;
    indexDbs(env);
    // WATCHDOG_CRON = observability watchdog (per-machine heartbeat-age gauge + D1 size).
    // DAILY_CRON = the R2 staging sweep alongside the sequential D1 maintenance chain.
    if (controller.cron === WATCHDOG_CRON) {
      ctx.waitUntil(runWatchdog(env));
      ctx.waitUntil(reconcileCatalog(env));
      return;
    }

    if (controller.cron !== DAILY_CRON) {
      return;
    }

    ctx.waitUntil(runDailyStep(env, STAGING_PRUNE));
    ctx.waitUntil(runDailyD1Maintenance(env));
  },
} satisfies ExportedHandler<Env, HubQueueMessage>;
