/** GET /s/{id}/blob/{block_id}?v={hash} — serve an indexed image/document from R2. */

import { SHARD_META_SELECT_SQL } from '../index-layout.mjs';
import { indexDbFor, isShardLayoutVerified, recordOrVerifyShardMeta, type ShardMetaRow } from '../index-shards';
import { MAX_CODEX_JSONL_LINE_BYTES } from '../ingest/jsonl';
import { imageMediaType } from '../ingest/normalize';
import { blobVersionOf } from './session';

// Only these raster types are safe to render inline from the viewer origin. Everything else —
// documents, SVG, text/html, unknown/absent — is transcript-controlled and could execute script
// same-origin, so it is forced to a download with an inert content-type.
const INLINE_IMAGE_TYPES: Record<string, true> = {
  'image/png': true, 'image/jpeg': true, 'image/gif': true, 'image/webp': true,
};

interface IndexedBlockRow {
  byte_start: number | null;
  byte_len: number | null;
  media_byte_start: number | null;
  media_byte_len: number | null;
  media_type: string | null;
  block_index: number;
  btype: string;
  file_id: number;
}

interface FileRow {
  r2_key: string;
  content_hash: string;
  harness: string | null;
  size: number;
  parse_state: string;
}

export async function blobEndpoint(sessionId: string, blockId: string, url: URL, env: Env): Promise<Response> {
  const id = Number(blockId);
  if (!Number.isSafeInteger(id) || id < 0) return notFound();

  const shardDb = indexDbFor(env, sessionId);
  const blockStmt = shardDb.prepare(
    `SELECT byte_start, byte_len, block_index, btype, media_byte_start,
            media_byte_len, media_type, file_id
     FROM blocks WHERE id = ?1 AND session_id = ?2`,
  ).bind(id, sessionId);
  let block: IndexedBlockRow | null;
  if (isShardLayoutVerified(env, sessionId)) {
    block = await blockStmt.first<IndexedBlockRow>();
  } else {
    // Piggyback shard_meta verification onto the single-shard read to avoid an extra cold-start RTT.
    const [metaRes, blockRes] = await shardDb.batch([
      shardDb.prepare(SHARD_META_SELECT_SQL),
      blockStmt,
    ]) as [D1Result<ShardMetaRow>, D1Result<IndexedBlockRow>];
    await recordOrVerifyShardMeta(env, sessionId, metaRes.results[0]);
    block = blockRes.results[0] ?? null;
  }
  if (!block) return notFound();
  const file = await env.DB.prepare(
    'SELECT r2_key, content_hash, harness, size, parse_state FROM files WHERE id = ?1',
  )
    .bind(block.file_id)
    .first<FileRow>();
  if (!file) return notFound();
  const row = { ...block, ...file };
  if (row.byte_start === null || row.byte_len === null) return notFound();
  if (row.btype !== 'image' && row.btype !== 'document') return notFound();

  // Bind immutable media URLs to the file bytes, including legacy block ids retained by migration. A stale/absent
  // `v` (e.g. cached HTML after a reindex) redirects to the current URL; only an exact match earns immutable.
  const currentVersion = blobVersionOf(row.content_hash);
  const suppliedV = url.searchParams.get('v');
  if (currentVersion && suppliedV !== currentVersion) {
    return Response.redirect(new URL(`${url.pathname}?v=${currentVersion}`, url).toString(), 302);
  }

  let bytes: Uint8Array;
  let mime: string;
  if (row.harness === 'codex') {
    const offset = row.media_byte_start;
    const length = row.media_byte_len;
    const lineEnd = row.byte_start + row.byte_len;
    // Old rows must be reindexed. Never fall back to parsing a 14 MB Codex line, and never
    // use an invalid/corrupt range to read a different part of the object.
    if (row.parse_state !== 'parsed' || row.btype !== 'image' ||
        INLINE_IMAGE_TYPES[row.media_type ?? ''] !== true ||
        offset === null || length === null || !Number.isSafeInteger(row.byte_start) ||
        !Number.isSafeInteger(row.byte_len) || !Number.isSafeInteger(row.size) ||
        !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        row.byte_start < 0 || row.byte_len <= 0 || row.size <= 0 || offset < 0 ||
        length <= 0 || length > MAX_CODEX_JSONL_LINE_BYTES ||
        !Number.isSafeInteger(offset + length) || !Number.isSafeInteger(lineEnd) ||
        offset < row.byte_start || offset + length > lineEnd || lineEnd > row.size) return notFound();
    const obj = await env.RAW.get(row.r2_key, { range: { offset, length } });
    if (!obj) return notFound();
    const data = await obj.text();
    if (data.length !== length || length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return notFound();
    try {
      bytes = base64ToBytes(data, false);
    } catch {
      return notFound();
    }
    mime = row.media_type!;
  } else {
    const obj = await env.RAW.get(row.r2_key, { range: { offset: row.byte_start, length: row.byte_len } });
    if (!obj) return notFound();
    const text = await obj.text();
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(text.replace(/\n$/, '')) as Record<string, unknown>;
    } catch {
      return notFound();
    }
    const media = extractMediaAt(envelope, row.block_index);
    if (!media) return notFound();
    try {
      bytes = base64ToBytes(media.data);
    } catch {
      return notFound();
    }
    mime = media.mediaType.toLowerCase();
  }
  const inlineSafe = row.btype === 'image' && INLINE_IMAGE_TYPES[mime] === true;

  const headers: Record<string, string> = {
    // We only reach here version-matched (mismatches redirected above); an unversionable file gets no-cache.
    'cache-control': currentVersion ? 'private, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (inlineSafe) {
    headers['content-type'] = mime;
    // Belt-and-suspenders: even a raster type renders in a scriptless sandbox.
    headers['content-security-policy'] = 'sandbox';
  } else {
    headers['content-type'] = 'application/octet-stream';
    headers['content-disposition'] = `attachment; filename="blob-${id}"`;
  }

  return new Response(bytes as BufferSource, { headers });
}

/**
 * Reproduce the parser's per-line block ordering and return the base64 media source at `blockIndex`.
 * Mirrors claude-code.ts blocksFrom yield conditions, including images nested in tool_result content,
 * so block_index lines up with the indexed row.
 */
function extractMediaAt(envelope: Record<string, unknown>, blockIndex: number): { data: string; mediaType: string } | null {
  const msg = isObj(envelope.message) ? envelope.message : undefined;
  const content = msg?.content ?? envelope.content;
  const list: unknown[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];

  let out = 0;
  for (const raw of list) {
    if (!isObj(raw) || !yieldsBlock(raw)) continue;
    if (out === blockIndex) return mediaFromRaw(raw);
    out++;
    if (raw.type !== 'tool_result' || !Array.isArray(raw.content)) continue;
    for (const nested of raw.content) {
      if (!isObj(nested) || nested.type !== 'image') continue;
      if (out === blockIndex) return mediaFromRaw(nested);
      out++;
    }
  }
  return null;
}


function mediaFromRaw(raw: Record<string, unknown>): { data: string; mediaType: string } | null {
  if (raw.type !== 'image' && raw.type !== 'document') return null;
  const source = isObj(raw.source) ? raw.source : undefined;
  const data = str(source?.data) ?? str(raw.data);
  const mediaType = imageMediaType(raw);
  if (!data || !mediaType) return null;
  return { data, mediaType };
}

/**
 * True when the parser's blocksFrom() would emit a block for this content item, so extractMediaAt counts
 * block_index the same way the indexer did. This MUST stay case-for-case identical to blocksFrom() in
 * claude-code.ts — any drift silently misaligns block_index and 404s (or mis-serves) media. Pinned mapping:
 *   text     -> yields only when str(raw.text) is non-empty
 *   thinking -> yields only when str(raw.thinking) is non-empty
 *   tool_use / tool_result / image / document -> always yield
 *   default (unknown types, e.g. server_tool_use) -> parser's default now yields a capped-JSON TEXT block,
 *     so it MUST count here too (a prior version returned false and dropped media after an unknown item).
 * (blocksFrom also `continue`s on non-object items; extractMediaAt applies that same isObj() guard.)
 * Note: the synthetic btype='compaction' block rows the indexer writes for codex marker turns are NOT
 * produced by blocksFrom and never carry media, so they don't affect this claude-content parity — and the
 * blob endpoint rejects any non-image/document btype before it reaches here.
 */
function yieldsBlock(raw: Record<string, unknown>): boolean {
  switch (raw.type) {
    case 'text':
      return !!str(raw.text);
    case 'thinking':
      return !!str(raw.thinking);
    case 'tool_use':
    case 'tool_result':
    case 'image':
    case 'document':
      return true;
    default:
      return true;
  }
}

function base64ToBytes(b64: string, allowWhitespace = true): Uint8Array {
  const bin = atob(allowWhitespace ? b64.replace(/\s/g, '') : b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function notFound(): Response {
  return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
