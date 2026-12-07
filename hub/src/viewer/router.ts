import { originOk, readSession } from '../auth/session';
import { webauthnRoute } from '../auth/webauthn';
import { readGrantBrowserRoute } from '../auth/read-grants';
import { previewBearerTokenOk, previewHumanIdentity, PREVIEW_SESSION_COOKIE } from '../auth/identity';
import { assertShardLayoutFor } from '../index-shards';
import { syncSessionCatalog } from '../session-catalog';
import { assetEndpoint } from './assets';
import { blobEndpoint } from './blob';
import { exportZipEndpoint } from './export';
import { machinesPage } from './machines';
import { ompQaPage } from './omp-qa';
import { reportsPage } from './reports';
import { searchPage } from './search';
import { sessionPage, TURNS_PER_PAGE } from './session';
import { skillPage, skillsPage } from './skills';
import { statsPage } from './stats';
/**
 * Host-routed viewer.
 *
 * Development is loopback-only and open. Production uses only its passkey session.
 * Preview browsers authenticate with the per-PR bearer: visiting `/?token=…` (the URL
 * `preview:open` prints) sets the `__Host` session cookie and every later request rides
 * it. There is no login page, passkey surface, or production session in preview.
 */
export async function viewerRoute(
  request: Request,
  url: URL,
  env: Env,
  onCatalogMutation?: () => void,
): Promise<Response> {
  const res = await viewerResponse(request, url, env, onCatalogMutation);
  // A viewer URL ends in the session id, and an OMP subagent id ends in `.jsonl`
  // (`omp:<parent>:<Agent>.jsonl`). Firefox sniffs that path suffix and hands the response to its
  // JSON Lines viewer even though it is `text/html`, so the transcript renders as a column of
  // `JSON.parse: unexpected character` errors. `nosniff` is the documented opt-out, and it is the
  // right header anyway for pages and blobs assembled from uploaded agent transcripts.
  if (res.headers.get('x-content-type-options') === 'nosniff') return res;
  // Rebuilt rather than mutated: the blob endpoint's redirects come from `Response.redirect`,
  // whose headers are immutable. The body is moved, not copied.
  const sniffProof = new Response(res.body, res);
  sniffProof.headers.set('x-content-type-options', 'nosniff');
  return sniffProof;
}

async function viewerResponse(
  request: Request,
  url: URL,
  env: Env,
  onCatalogMutation?: () => void,
): Promise<Response> {
  // Preview has no local login or WebAuthn surface. Those routes would create/read a
  // production viewer session and must never be reachable through PR code.
  if (env.ENVIRONMENT !== 'preview') {
    const authResp = await webauthnRoute(request, url, env);
    if (authResp) return authResp;
    // The grant page needs no viewer session — the fresh passkey ceremony IS the auth,
    // exactly like /login. Preview must never reach it (same rule as webauthnRoute).
    const grantResp = await readGrantBrowserRoute(request, url, env);
    if (grantResp) return grantResp;
  } else if (request.method === 'GET') {
    const token = url.searchParams.get('token');
    if (token !== null && await previewBearerTokenOk(token, env)) {
      // Mint the browser session, then redirect to the same URL without the token so it
      // doesn't linger in the address bar or get copied onward with links.
      const clean = new URL(url);
      clean.searchParams.delete('token');
      return new Response(null, {
        status: 302,
        headers: {
          location: clean.pathname + clean.search,
          'set-cookie': `${PREVIEW_SESSION_COOKIE}=${token}; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400`,
          'cache-control': 'no-store',
        },
      });
    }
  }

  const access = await viewerAccess(request, env);
  if (access === 'deny') {
    if (env.ENVIRONMENT === 'preview') {
      return new Response('unauthorized', { status: 401, headers: { 'cache-control': 'no-store' } });
    }
    return new Response(null, { status: 302, headers: { location: '/login' } });
  }

  let res: Response;
  if (request.method === 'GET') {
    res = await handle(url, env);
  } else if (request.method === 'POST') {
    res = await handlePost(request, url, env, onCatalogMutation);
  } else {
    res = new Response('method not allowed', { status: 405 });
  }
  return res;
}

type Access = 'pass' | 'deny';

async function viewerAccess(request: Request, env: Env): Promise<Access> {
  if (env.ENVIRONMENT === 'development') return 'pass';
  if (env.ENVIRONMENT === 'preview') {
    return (await previewHumanIdentity(request, env)).kind === 'human' ? 'pass' : 'deny';
  }
  // Unknown or missing environments follow the production fail-closed path. Edge
  // assertions are deliberately ignored here.
  return (await readSession(request, env)) ? 'pass' : 'deny';
}

function handle(url: URL, env: Env): Promise<Response> {
  const path = url.pathname;
  if (path === '/' || path === '') return searchPage(url, env);
  if (path === '/machines') return machinesPage(env);
  if (path === '/stats') return statsPage(url, env);
  if (path === '/omp-qa') return ompQaPage(url, env);
  if (path === '/reports') return reportsPage(url, env);
  if (path === '/skills') return skillsPage(env);
  const skill = path.match(/^\/skills\/(\d+)\/?$/);
  if (skill) {
    const fileId = Number(skill[1]);
    if (!Number.isSafeInteger(fileId) || fileId <= 0) {
      return Promise.resolve(new Response('skill not found', { status: 404 }));
    }
    return skillPage(fileId, env);
  }
  const asset = path.match(/^\/s\/([^/]+)\/asset\/([^/]+)\/([^/]+)$/);
  if (asset) {
    return assetEndpoint(
      decodeURIComponent(asset[1]!),
      decodeURIComponent(asset[2]!),
      decodeURIComponent(asset[3]!),
      url,
      env,
    );
  }

  const blob = path.match(/^\/s\/([^/]+)\/blob\/([^/]+)$/);
  if (blob) return blobEndpoint(decodeURIComponent(blob[1]!), decodeURIComponent(blob[2]!), url, env);
  const exportZip = path.match(/^\/s\/([^/]+)\/export\.zip$/);
  if (exportZip) return exportZipEndpoint(decodeURIComponent(exportZip[1]!), env);
  const session = path.match(/^\/s\/([^/]+)\/?$/);
  if (session) return sessionPage(decodeURIComponent(session[1]!), url, env);

  return Promise.resolve(
    new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
  );
}

async function handlePost(
  request: Request,
  url: URL,
  env: Env,
  onCatalogMutation?: () => void,
): Promise<Response> {
  const turnStar = url.pathname.match(/^\/s\/([^/]+)\/turns\/(\d+)\/(star|unstar)$/);
  if (!turnStar) return new Response('not found', { status: 404 });
  if (!originOk(request)) return new Response('forbidden', { status: 403 });

  const sessionId = decodeURIComponent(turnStar[1]!);
  const turnIndex = Number(turnStar[2]);
  if (!Number.isSafeInteger(turnIndex)) return new Response('turn not found', { status: 404 });
  const turn = await env.DB.prepare(
    `SELECT f.content_hash, s.canonical_file_id, s.updated_at, s.index_state
     FROM sessions s
     JOIN files f ON f.id = s.canonical_file_id
     WHERE s.session_id = ?1`,
  )
    .bind(sessionId)
    .first<{
      content_hash: string;
      canonical_file_id: number;
      updated_at: string | null;
      index_state: string;
    }>();
  if (!turn) return new Response('turn not found', { status: 404 });

  const form = await request.formData().catch(() => null);
  const turnKey = form?.get('turn_key');
  const transcriptRevision = form?.get('transcript_revision');
  if (typeof turnKey !== 'string' || turnKey.length === 0 || turnKey.length > 1024) {
    return new Response('bad turn key', { status: 400 });
  }
  const currentRevision = `${turn.content_hash}:${turn.updated_at ?? ''}`;
  if (
    turn.index_state !== 'ready' ||
    typeof transcriptRevision !== 'string' ||
    transcriptRevision !== currentRevision
  ) {
    return new Response('stale transcript', { status: 409 });
  }
  const { db: shardDb } = await assertShardLayoutFor(env, sessionId);
  const present = await shardDb.prepare(
    `SELECT 1 AS present FROM blocks
     WHERE session_id = ?1 AND file_id = ?2 AND turn_index = ?3 AND btype != 'compaction'
     LIMIT 1`,
  )
    .bind(sessionId, turn.canonical_file_id, turnIndex)
    .first<{ present: number }>();
  if (!present) return new Response('turn not found', { status: 404 });

  // The shard existence check is not a cross-database transaction. Ingest invalidates main
  // readiness before replacing blocks; this main-only CAS rechecks that same source revision
  // and canonical file before either mutation can commit.
  onCatalogMutation?.();
  const revisionGuard = `SELECT 1
    FROM sessions s JOIN files f ON f.id = s.canonical_file_id
    WHERE s.session_id = ?1
      AND s.index_state = 'ready'
      AND s.canonical_file_id = ?3
      AND f.content_hash || ':' || COALESCE(s.updated_at, '') = ?4`;
  let applied: { applied: number } | null;
  if (turnStar[3] === 'star') {
    applied = await env.DB.prepare(
      `INSERT INTO starred_turns (session_id, turn_key)
       SELECT ?1, ?2 WHERE EXISTS (${revisionGuard})
       ON CONFLICT (session_id, turn_key) DO UPDATE SET turn_key = excluded.turn_key
       RETURNING 1 AS applied`,
    )
      .bind(sessionId, turnKey, turn.canonical_file_id, transcriptRevision)
      .first<{ applied: number }>();
  } else {
    const [guard] = await env.DB.batch<{ applied: number }>([
      env.DB.prepare(`SELECT 1 AS applied WHERE EXISTS (${revisionGuard})`)
        .bind(sessionId, turnKey, turn.canonical_file_id, transcriptRevision),
      env.DB.prepare(
        `DELETE FROM starred_turns
         WHERE session_id = ?1 AND turn_key = ?2 AND EXISTS (${revisionGuard})`,
      ).bind(sessionId, turnKey, turn.canonical_file_id, transcriptRevision),
    ]);
    applied = guard?.results[0] ?? null;
  }
  if (!applied) return new Response('stale transcript', { status: 409 });
  let catalogPending = false;
  try {
    catalogPending = (await syncSessionCatalog(env, [sessionId])).state === 'pending';
  } catch (error) {
    catalogPending = true;
    // The main star mutation has committed. Its trigger-backed outbox remains durable if
    // replication fails, so do not turn an applied mutation into an apparent HTTP failure.
    console.error(JSON.stringify({
      event: 'hub.index_catalog.sync_failed',
      session_id: sessionId,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
  if (catalogPending) {
    try {
      await env.ROLLUP_QUEUE.send({ kind: 'index-catalog' });
    } catch (queueError) {
      // Request-completion and scheduled reconciliation can still drain the durable outbox.
      console.error(JSON.stringify({
        event: 'hub.index_catalog.enqueue_failed',
        session_id: sessionId,
        error: queueError instanceof Error ? queueError.message : String(queueError),
      }));
    }
  }

  const page = Math.floor(turnIndex / TURNS_PER_PAGE) + 1;
  const view = url.searchParams.get('view') === 'effective' ? 'effective' : 'chronological';
  const location = `/s/${encodeURIComponent(sessionId)}?page=${page}&view=${view}#t${turnIndex}`;
  return new Response(null, { status: 303, headers: { location } });
}
