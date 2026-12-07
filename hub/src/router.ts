import { machineIdentity } from './auth/identity';
import { grantIdentity, readGrantApiRoute, type GrantIdentity } from './auth/read-grants';
import {
 cloudflareOAuthStatus,
 completeCloudflareOAuth,
 disconnectCloudflareOAuth,
 startCloudflareOAuth,
} from './auth/cloudflare-oauth';
import { ingestOmpQa } from './api/omp-qa';
import { abortMultipart, completeMultipart, createMultipart, uploadPart } from './api/multipart';
import { adminMachines, heartbeat, listMachines, priceUsageSlice, reindex, sessionRollupJob, status, statusBody, usage } from './api/ops';
import { bootstrap } from './api/bootstrap';
import { probeClientCert, renewCert } from './api/certs';
import { search } from './api/search';
import { getSession, getSessionRaw, listSessions } from './api/sessions';
import { checkFiles, putFile } from './api/upload';
import { detect } from './ingest/detect';
import { viewerRoute } from './viewer/router';
import { continueReindexRange, createReindexRange, getReindexRange } from './reindex-range';

/** decodeURIComponent that returns null instead of throwing on a malformed %-sequence, so a bad
 * path/id segment becomes a 400 rather than an uncaught 500. */
function safeDecode(segment: string): string | null {
 try {
  return decodeURIComponent(segment);
 } catch {
  return null;
 }
}


export async function route(
 request: Request,
 env: Env,
 _ctx: ExecutionContext,
 onCatalogMutation?: () => void,
): Promise<Response> {
 const url = new URL(request.url);

 if (url.pathname === '/healthz') {
  if (env.ENVIRONMENT !== 'development') {
   return Response.json({
    ok: true,
    environment: env.ENVIRONMENT,
    indexMode: env.INDEX_MODE,
    deploymentRevision: env.DEPLOYMENT_REVISION,
    indexShardCount: Number(env.INDEX_SHARD_COUNT),
   }, { headers: { 'Cache-Control': 'no-store' } });
  }
  return Response.json({
   ok: true,
   environment: env.ENVIRONMENT,
   indexMode: env.INDEX_MODE,
   deploymentRevision: env.DEPLOYMENT_REVISION,
   indexShardCount: Number(env.INDEX_SHARD_COUNT),
   environmentId: env.ENVIRONMENT_ID,
   environmentNonce: env.ENVIRONMENT_NONCE,
   buildInputDigest: env.BUILD_INPUT_DIGEST,
   artifactDigest: env.ARTIFACT_DIGEST,
   migrationDigest: env.MIGRATION_DIGEST,
   schemaDigest: env.SCHEMA_DIGEST,
   pendingMigrations: Number(env.PENDING_MIGRATIONS ?? -1),
   seedDigest: env.SEED_DIGEST,
  });
 }

 if (env.INDEX_MODE === 'maintenance') {
  return Response.json({ error: 'index_migration_in_progress' }, {
   status: 503,
   headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' },
  });
 }

 if (url.pathname === '/omp-qa' && request.method === 'POST') {
  return ingestOmpQa(request, env);
 }

 // Cloudflare's browser redirect cannot use the mTLS-only API hostname. The random, five-minute,
 // one-use OAuth state is created only by a current admin identity and validated inside the broker.
 if (url.hostname === env.VIEWER_HOST && url.pathname === '/oauth/cloudflare/callback' && request.method === 'GET') {
  return completeCloudflareOAuth(url, env);
 }

 const apiOAuthCallback = url.hostname === env.API_HOST && url.pathname === '/oauth/cloudflare/callback';
 // Preview serves API and viewer from ONE workers.dev hostname (API_HOST === VIEWER_HOST),
 // so its dispatch is by pathname alone; the host-wide API catch exists for production's
 // mTLS-only API_HOST, which must never serve viewer pages.
 if (url.pathname.startsWith('/api/')
  || apiOAuthCallback
  || (env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'preview' && url.hostname === env.API_HOST)) {
  return apiRoute(request, url, env, onCatalogMutation);
 }
 return viewerRoute(request, url, env, onCatalogMutation);
}


async function apiRoute(
 request: Request,
 url: URL,
 env: Env,
 onCatalogMutation?: () => void,
): Promise<Response> {

 if (url.pathname === '/api/v1/preview/diagnostics') return previewDiagnostics(request, env);

 // Viewer-host read-grant exchange authenticates itself (single-use code + PKCE verifier);
 // it never mints anything beyond the read-only bearer the passkey ceremony approved.
 const grantExchange = await readGrantApiRoute(request, url, env);
 if (grantExchange) return grantExchange;

 const identity = await machineIdentity(request, env);
 const path = url.pathname;
 const method = request.method;

 // /api/v1/files/check is a single path segment after files/ — it does NOT match the 3-capture
 // file route below (which needs machine/store/relpath), so this ordering is unambiguous.
 if (path === '/api/v1/files/check' && method === 'POST') return checkFiles(request, env, identity);

 const fileMatch = path.match(/^\/api\/v1\/files\/([^/]+)\/([^/]+)\/(.+)$/);
 if (fileMatch) {
  const relpath = safeDecode(fileMatch[3]!);
  if (relpath === null) return Response.json({ error: 'bad_path' }, { status: 400 });
  const machineId = fileMatch[1]!;
  const store = fileMatch[2]!;
  const params = url.searchParams;
  // Multipart upload for files over the collector's threshold (Cloudflare caps a single request
  // body at 100MB — see multipart.ts). Same path, disambiguated by method + query:
  //   POST ?uploads              -> open      PUT ?uploadId&partNumber -> part
  //   POST ?uploadId             -> complete  DELETE ?uploadId         -> abort
  if (method === 'POST' && params.has('uploads')) return createMultipart(request, env, identity, machineId, store, relpath);
  if (method === 'PUT' && params.has('uploadId')) return uploadPart(request, env, identity, machineId, store, relpath, params);
  if (method === 'POST' && params.has('uploadId')) {
   if (detect(store, relpath, machineId).kind !== 'other') onCatalogMutation?.();
   return completeMultipart(request, env, identity, machineId, store, relpath, params);
  }
  if (method === 'DELETE' && params.has('uploadId')) return abortMultipart(env, identity, machineId, store, relpath, params);
  if (method === 'PUT') {
   if (detect(store, relpath, machineId).kind !== 'other') onCatalogMutation?.();
   return putFile(request, env, identity, machineId, store, relpath);
  }
 }
 if (path === '/api/v1/heartbeat' && method === 'POST') return heartbeat(request, env, identity);
 // Cert renewal authenticates on the still-valid old cert (current OR prev-in-window), so it
 // gates itself — kept out of the read-API block below like heartbeat/upload.
 if (path === '/api/v1/certs/renew' && method === 'POST') return renewCert(request, env, identity);

 // Read APIs: any enrolled machine (or dev identity) may query. A passkey-minted read
 // grant is accepted only on VIEWER_HOST and reaches ONLY the explicit allow-list below —
 // never the machine/admin routes — so additions after this gate stay machine-only.
 if (identity.kind !== 'machine') {
  const grant = await grantIdentity(request, env);
  const granted = grant ? await grantReadRoute(request, url, env, grant) : null;
  return granted ?? Response.json({ error: 'unauthorized' }, { status: 401 });
 }

 if (path === '/api/v1/bootstrap' && method === 'GET') return bootstrap(env, identity);

 // No agent moves prod bytes without a passkey: in production, session CONTENT — /api/v1/sessions*
 // (list, detail, raw, ndjson export) and /api/v1/search — is reachable only through a
 // passkey-minted read grant (grantReadRoute above). Machine certs are ingest credentials; a
 // stolen one must not be able to read the backup corpus. The content-free aggregates below
 // (/machines, /status, /usage) stay cert-readable for unattended fleet monitoring. Development
 // keeps cert/dev reads for the local loop and this repo's tests; preview's deploy smoke reads
 // synthetic seeds back through the candidate identity, and prod bytes only ever reach preview
 // via the passkey-gated debug exchange — so both are exempt. Deny-unless-known-exempt: an
 // unrecognized/missing ENVIRONMENT severs, matching machineIdentity's fail-closed philosophy.
 const certReadsExempt = env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'preview';
 if (!certReadsExempt && (path === '/api/v1/search' || path === '/api/v1/sessions' || path.startsWith('/api/v1/sessions/'))) {
  return Response.json({ error: 'passkey_grant_required' }, { status: 403 });
 }

 if (path === '/api/v1/search' && method === 'GET') return search(url, env);
 if (path === '/api/v1/sessions' && method === 'GET') return listSessions(url, env);
 const sessionMatch = path.match(/^\/api\/v1\/sessions\/([^/]+)(\/raw)?$/);
 if (sessionMatch && method === 'GET') {
  // Decode the id segment: new prompt-log ids contain ':' (promptlog:machine:store), which a
  // correct client sends as promptlog%3A… — an un-decoded lookup would 404. Guard a malformed %
  // sequence to a 400 rather than letting decodeURIComponent throw a 500. (The viewer route already decodes.)
  const sessionId = safeDecode(sessionMatch[1]!);
  if (sessionId === null) return Response.json({ error: 'bad_session_id' }, { status: 400 });
  return sessionMatch[2] ? getSessionRaw(sessionId, request, env) : getSession(sessionId, env);
 }
 if (path === '/api/v1/machines' && method === 'GET') return listMachines(env);
 if (path === '/api/v1/status' && method === 'GET') return status(env, identity);
 if (path === '/api/v1/usage' && method === 'GET') return usage(url, env);
 // Admin routes require the CURRENT cert slot, not an in-grace previous one: a rotated-out admin cert
 // must not run fleet-wide writes/reindex during its 7-day grace window (identity.ts certSlot).
 const rangeJobMatch = path.match(/^\/api\/v1\/admin\/reindex-range\/([^/]+)$/);
 if (path === '/api/v1/admin/reindex-range' || rangeJobMatch) {
  if (!identity.isAdmin) return Response.json({ error: 'forbidden' }, { status: 403 });
  if (identity.certSlot !== 'current') return Response.json({ error: 'admin_requires_current_cert' }, { status: 403 });
  if (!rangeJobMatch && method === 'POST') return createReindexRange(request, env);
  if (rangeJobMatch && (method === 'GET' || method === 'POST')) {
   const jobId = safeDecode(rangeJobMatch[1]!);
   if (jobId === null) return Response.json({ error: 'bad_job_id' }, { status: 400 });
   if (method === 'GET') return getReindexRange(env, jobId);
   onCatalogMutation?.();
   return continueReindexRange(env, jobId);
  }
 }
 if (path === '/api/v1/admin/reindex' && method === 'POST') {
  if (identity.certSlot !== 'current') return Response.json({ error: 'admin_requires_current_cert' }, { status: 403 });
  onCatalogMutation?.();
  return reindex(request, env, identity);
 }
 if (path === '/api/v1/admin/price-usage' && method === 'POST') {
  if (identity.certSlot !== 'current') return Response.json({ error: 'admin_requires_current_cert' }, { status: 403 });
  onCatalogMutation?.();
  return priceUsageSlice(request, env, identity);
 }
 if (path === '/api/v1/admin/session-rollup' && method === 'POST') {
  return sessionRollupJob(request, env, identity);
 }
 const rollupJobMatch = path.match(/^\/api\/v1\/admin\/session-rollup\/([^/]+)$/);
 if (rollupJobMatch && method === 'GET') {
  const jobId = safeDecode(rollupJobMatch[1]!);
  if (jobId === null) return Response.json({ error: 'bad_job_id' }, { status: 400 });
  return sessionRollupJob(request, env, identity, jobId);
 }
 if (path === '/api/v1/admin/machines' && method === 'POST') {
  if (identity.certSlot !== 'current') return Response.json({ error: 'admin_requires_current_cert' }, { status: 403 });
  return adminMachines(request, env, identity);
 }
 if (path.startsWith('/api/v1/admin/cloudflare-oauth')) {
  if (!identity.isAdmin) return Response.json({ error: 'forbidden' }, { status: 403 });
  if (identity.certSlot !== 'current') return Response.json({ error: 'admin_requires_current_cert' }, { status: 403 });
  if (path === '/api/v1/admin/cloudflare-oauth/start' && method === 'POST') return startCloudflareOAuth(env);
  if (path === '/api/v1/admin/cloudflare-oauth/status' && method === 'GET') return cloudflareOAuthStatus(env);
  if (path === '/api/v1/admin/cloudflare-oauth/probe' && method === 'GET') return probeClientCert(env, url.searchParams.get('cert_id') ?? '');
  if (path === '/api/v1/admin/cloudflare-oauth/disconnect' && method === 'POST') return disconnectCloudflareOAuth(env);
 }

 return Response.json({ error: 'not_found' }, { status: 404 });
}

/**
 * The complete surface a passkey-minted read grant may reach: read-only session/usage/fleet
 * queries plus an identity echo. Uploads, heartbeat, bootstrap, cert renewal, and every
 * admin route are deliberately absent — those require machine identity.
 */
async function grantReadRoute(request: Request, url: URL, env: Env, grant: GrantIdentity): Promise<Response | null> {
 if (request.method !== 'GET') return null;
 const path = url.pathname;
 // Attribute passkey-approved egress: pairs with the per-resource access.* logs (which
 // carry no identity), so "which grant read which session" stays answerable post-hoc.
 console.log(JSON.stringify({ event: 'access.grant_read', grant: grant.grantId, label: grant.label, path }));
 if (path === '/api/v1/search') return search(url, env);
 if (path === '/api/v1/sessions') return listSessions(url, env);
 const sessionMatch = path.match(/^\/api\/v1\/sessions\/([^/]+)(\/raw)?$/);
 if (sessionMatch) {
  const sessionId = safeDecode(sessionMatch[1]!);
  if (sessionId === null) return Response.json({ error: 'bad_session_id' }, { status: 400 });
  return sessionMatch[2] ? getSessionRaw(sessionId, request, env) : getSession(sessionId, env);
 }
 if (path === '/api/v1/machines') return listMachines(env);
 if (path === '/api/v1/usage') return usage(url, env);
 if (path === '/api/v1/status') {
  // Same fleet-freshness body machine callers get (content-free), with the grant identity
  // echoed instead of a machine row — daily reports need the staleness data either way.
  return Response.json({
   identity: { kind: 'grant', label: grant.label, expires_at: grant.expiresAt },
   ...(await statusBody(env)),
  });
 }
 return null;
}

/** Authenticated deployment evidence for trusted preview smoke only. Public health stays terse. */
export async function previewDiagnostics(request: Request, env: Env): Promise<Response> {
 if (env.ENVIRONMENT !== 'preview' || request.method !== 'GET') {
  return Response.json({ error: 'not_found' }, { status: 404 });
 }
 const identity = await machineIdentity(request, env);
 if (identity.kind !== 'machine' || !identity.actor) {
  return Response.json({ error: 'unauthorized' }, {
   status: 401,
   headers: { 'cache-control': 'no-store' },
  });
 }
 const required = [
  env.PREVIEW_HEAD_SHA,
  env.PREVIEW_ARTIFACT_DIGEST,
  env.PREVIEW_PR_NUMBER,
  env.SCHEMA_DIGEST,
 ];
 if (required.some((value) => !value)) {
  return Response.json({ error: 'diagnostics_unconfigured' }, {
   status: 503,
   headers: { 'cache-control': 'no-store' },
  });
 }
 return Response.json({
  headSha: env.PREVIEW_HEAD_SHA,
  artifactDigest: env.PREVIEW_ARTIFACT_DIGEST,
  prNumber: Number(env.PREVIEW_PR_NUMBER),
  schemaDigest: env.SCHEMA_DIGEST,
 }, { headers: { 'cache-control': 'no-store' } });
}
