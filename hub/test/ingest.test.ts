import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { CC_SESSION_ID, ccAssistantLine, ccNoiseLines, ccUserLine } from './fixtures';
import { API, VIEWER } from './hosts';
import { PRICING_VERSION } from '../src/pricing-pass';
import { runSessionRollup } from '../src/session-rollup';
import { cacheBasisForHarness } from '../src/cache-basis';
import { indexDbFor, reserveBlockIds } from '../src/index-shards';
import { consumeParseBatch } from '../src/ingest/consumer';

const testEnv = env as unknown as Env;

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function putFile(machine: string, store: string, relpath: string, content: string): Promise<Response> {
  const body = new TextEncoder().encode(content);
  return SELF.fetch(`${API}/api/v1/files/${machine}/${store}/${encodeURIComponent(relpath)}`, {
    method: 'PUT',
    headers: {
      'x-dev-machine': machine,
      'x-content-hash': `sha256:${await sha256Hex(body)}`,
      'x-file-mtime': '2026-07-01T12:00:00Z',
      'content-length': String(body.length),
    },
    body,
  });
}

/** Drain: run the queue consumer over all pending files (tests don't get automatic delivery). */
async function drainQueue(): Promise<void> {
  const pending = await testEnv.DB.prepare("SELECT id, r2_key FROM files WHERE parse_state = 'pending'").all<{
    id: number;
    r2_key: string;
  }>();
  const messages = pending.results.map((r) => ({
    id: String(r.id),
    timestamp: new Date(),
    attempts: 1,
    body: { file_id: r.id, r2_key: r.r2_key, reason: 'upload' as const },
    ack() {},
    retry() {},
  }));
  if (messages.length === 0) return;
  await worker.queue({ queue: 'parse', messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<ParseMessage>, testEnv);
}

/** Deliver a single, explicitly-specified message — for tests that need to redeliver a
 * particular file regardless of its current parse_state (drainQueue only picks up 'pending').
 * An explicit contentHash simulates a message enqueued for a since-superseded upload — the
 * consumer's markParsed guard uses it to detect the row has since moved on. An explicit reason
 * simulates redelivering the exact message a prior recovery enqueue sent (reason: 'recover'),
 * which the consumer's catch path treats differently on failure than a plain 'upload' retry. */
async function deliverOne(fileId: number, r2Key: string, contentHash?: string, reason: ParseMessage['reason'] = 'upload'): Promise<void> {
  const message = {
    id: String(fileId),
    timestamp: new Date(),
    attempts: 1,
    body: { file_id: fileId, r2_key: r2Key, reason, ...(contentHash !== undefined ? { content_hash: contentHash } : {}) },
    ack() {},
    retry() {},
  };
  await worker.queue(
    { queue: 'parse', messages: [message], ackAll() {}, retryAll() {} } as unknown as MessageBatch<ParseMessage>,
    testEnv,
  );
}

const SESSION_CONTENT = [
  ...ccNoiseLines(),
  ccUserLine({ uuid: 'u1', text: 'find the melting point of gallium in our notes' }),
  ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', toolUse: { id: 'toolu_9', name: 'Grep', input: { pattern: 'gallium' } } }),
  ccUserLine({
    uuid: 'u2',
    parentUuid: 'a1',
    toolResult: { toolUseId: 'toolu_9', content: 'notes.md: gallium melts at 29.76 C' },
  }),
  ccAssistantLine({ uuid: 'a2', parentUuid: 'u2', text: 'Gallium melts just below body temperature.' }),
].join('\n');

function projectSessionLine(sessionId: string, cwd: string, text: string): string {
  const line = JSON.parse(ccUserLine({ uuid: `${sessionId}-user`, text })) as {
    sessionId: string;
    cwd: string;
  };
  line.sessionId = sessionId;
  line.cwd = cwd;
  return JSON.stringify(line);
}

describe('cache basis classification', () => {
  it('classifies known transcript sources and fails closed for unknown harnesses', () => {
    expect(cacheBasisForHarness('omp')).toBe('disjoint');
    expect(cacheBasisForHarness('claude-code')).toBe('disjoint');
    expect(cacheBasisForHarness('codex')).toBe('subset');
    expect(cacheBasisForHarness('agy')).toBe('disjoint');
    expect(cacheBasisForHarness('antigravity')).toBe('disjoint');
    expect(cacheBasisForHarness('future-harness')).toBeNull();
    expect(cacheBasisForHarness('toString')).toBeNull();
    expect(cacheBasisForHarness(null)).toBeNull();
  });
});

describe('ingest pipeline end-to-end', () => {
  beforeAll(async () => {
    const res = await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${CC_SESSION_ID}.jsonl`, SESSION_CONTENT);
    expect(res.status).toBe(201);
    await drainQueue();
  });

  it('indexes the session with facet metadata and usage rollups', async () => {
    const row = await testEnv.DB.prepare('SELECT * FROM sessions WHERE session_id = ?1').bind(CC_SESSION_ID).first();
    expect(row).toBeTruthy();
    expect(row!.harness).toBe('claude-code');
    expect(row!.machine_id).toBe('testbox-wsl');
    expect(row!.index_state).toBe('ready');
    expect(row!.title).toBe('Demo session about parsing');
    expect(Number(row!.tokens_in)).toBeGreaterThan(0);

    const usage = await testEnv.DB.prepare(
      'SELECT COUNT(*) AS n, MIN(cache_basis) AS cache_basis FROM usage WHERE session_id = ?1',
    )
      .bind(CC_SESSION_ID)
      .first<{ n: number; cache_basis: string | null }>();
    expect(usage!.n).toBe(2); // two assistant turns
    expect(usage!.cache_basis).toBe('disjoint');
  });

  it('stores a cost subtotal that agrees with the usage rows it was written alongside', async () => {
    // The list sorts by `sessions.cost_usd` and never touches `usage`, so a subtotal the write path
    // forgot to fill leaves every session at "no usage" forever — the columns default to 0/NULL and
    // nothing but the ingest write and the pricing pass ever revisit them.
    const stored = await testEnv.DB.prepare('SELECT cost_usd, cost_calls, cost_priced_calls FROM sessions WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ cost_usd: number | null; cost_calls: number; cost_priced_calls: number }>();
    const truth = await testEnv.DB.prepare(
      'SELECT SUM(usd) AS usd, COUNT(*) AS calls, COUNT(usd) AS priced FROM usage WHERE session_id = ?1',
    )
      .bind(CC_SESSION_ID)
      .first<{ usd: number | null; calls: number; priced: number }>();
    expect(truth?.calls, 'the fixture stopped carrying usage, so this asserts nothing').toBe(2);
    expect(stored?.cost_calls).toBe(truth?.calls);
    expect(stored?.cost_priced_calls).toBe(truth?.priced);
    expect(stored?.cost_usd).toBe(truth?.usd);
  });

  it('finds tool_result text through full-text search with snippets and facets', async () => {
    const res = await SELF.fetch(`${API}/api/v1/search?q=gallium&facets=1`, {
      headers: { 'x-dev-machine': 'testbox-wsl' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hits: Array<{ snippet: string; session_id: string }>; facets: Record<string, Record<string, number>> };
    expect(body.hits.length).toBeGreaterThan(0);
    expect(body.hits[0]!.session_id).toBe(CC_SESSION_ID);
    expect(body.hits.some((h) => h.snippet.includes('<mark>'))).toBe(true);
    expect(body.facets['harness']!['claude-code']).toBe(1);
  });

  it('is idempotent: unchanged re-upload is a no-op; changed re-upload replaces rows without duplication', async () => {
    await runSessionRollup(testEnv);
    const rollupBefore = await testEnv.DB.prepare(
      'SELECT generation, status FROM session_rollup_state WHERE session_id = ?1',
    ).bind(CC_SESSION_ID).first<{ generation: string; status: string }>();
    expect(rollupBefore?.status).toBe('ready');
    const before = await indexDbFor(testEnv, CC_SESSION_ID).prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ n: number }>();

    const unchanged = await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${CC_SESSION_ID}.jsonl`, SESSION_CONTENT);
    expect(unchanged.status).toBe(200);
    expect(((await unchanged.json()) as { status: string }).status).toBe('unchanged');

    // Session grew by one turn (the append-only case).
    const grown = SESSION_CONTENT + '\n' + ccUserLine({ uuid: 'u3', parentUuid: 'a2', text: 'thanks, noted!' });
    const res = await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${CC_SESSION_ID}.jsonl`, grown);
    expect(res.status).toBe(201);
    await drainQueue();
    const rollupAfter = await testEnv.DB.prepare(
      'SELECT generation, status, eligible FROM session_rollup_state WHERE session_id = ?1',
    ).bind(CC_SESSION_ID).first<{ generation: string; status: string; eligible: number }>();
    expect(rollupAfter).toMatchObject({ status: 'pending', eligible: 1 });
    expect(rollupAfter?.generation).not.toBe(rollupBefore?.generation);
    await runSessionRollup(testEnv);
    expect(await testEnv.DB.prepare(
      'SELECT SUM(assistant_turns) AS turns, SUM(tool_calls) AS calls FROM session_rollup WHERE session_id = ?1',
    ).bind(CC_SESSION_ID).first()).toEqual({ turns: 2, calls: 1 });

    const after = await indexDbFor(testEnv, CC_SESSION_ID).prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ n: number }>();
    expect(after!.n).toBe(before!.n + 1);

    // FTS stayed in sync: the new text is findable, old text findable exactly once.
    const res2 = await SELF.fetch(`${API}/api/v1/search?q=noted`, {
      headers: { 'x-dev-machine': 'testbox-wsl' },
    });
    const body2 = (await res2.json()) as { hits: unknown[] };
    expect(body2.hits).toHaveLength(1);
  });

  it('sets project_name on insert and refreshes it on reparse and conflict update', async () => {
    const sessionId = '70707070-7070-4707-8707-707070707070';
    const relpath = `project-ingest/${sessionId}.jsonl`;
    const first = projectSessionLine(sessionId, '/home/tester/src/alpha-wt-feature', 'first project payload');
    expect((await putFile('testbox-wsl', 'claude-projects', relpath, first)).status).toBe(201);
    await drainQueue();

    const inserted = await testEnv.DB.prepare('SELECT project_name, canonical_file_id FROM sessions WHERE session_id = ?1')
      .bind(sessionId)
      .first<{ project_name: string | null; canonical_file_id: number }>();
    expect(inserted?.project_name).toBe('alpha');

    await testEnv.DB.prepare("UPDATE sessions SET project_name = 'stale' WHERE session_id = ?1").bind(sessionId).run();
    const file = await testEnv.DB.prepare('SELECT id, r2_key FROM files WHERE id = ?1')
      .bind(inserted!.canonical_file_id)
      .first<{ id: number; r2_key: string }>();
    await deliverOne(file!.id, file!.r2_key, undefined, 'reindex');
    expect(
      await testEnv.DB.prepare('SELECT project_name FROM sessions WHERE session_id = ?1').bind(sessionId).first(),
    ).toMatchObject({ project_name: 'alpha' });

    const changed = projectSessionLine(sessionId, 'C:\\src\\beta-project\\nested', 'changed project payload');
    expect((await putFile('testbox-wsl', 'claude-projects', relpath, changed)).status).toBe(201);
    await drainQueue();
    expect(
      await testEnv.DB.prepare('SELECT project_name FROM sessions WHERE session_id = ?1').bind(sessionId).first(),
    ).toMatchObject({ project_name: 'beta-project' });
  });

  it('dedupes the same session uploaded from a second machine (superseded, not double-indexed)', async () => {
    // A strictly smaller copy of the same session (as seen through the WSL /mnt/c double-mount):
    // the size tiebreak makes the fuller original canonical, deterministically.
    const truncatedCopy = SESSION_CONTENT.split('\n').slice(0, -1).join('\n');
    const res = await putFile('testbox-win', 'claude-projects', `C--src-demo/${CC_SESSION_ID}.jsonl`, truncatedCopy);
    expect(res.status).toBe(201);
    await drainQueue();

    const states = await testEnv.DB.prepare(
      'SELECT machine_id, parse_state FROM files WHERE session_id = ?1 ORDER BY machine_id',
    )
      .bind(CC_SESSION_ID)
      .all<{ machine_id: string; parse_state: string }>();
    const byMachine = Object.fromEntries(states.results.map((r) => [r.machine_id, r.parse_state]));
    expect(byMachine['testbox-wsl']).toBe('parsed');
    expect(byMachine['testbox-win']).toBe('superseded');

    const sessionCount = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ n: number }>();
    expect(sessionCount!.n).toBe(1);
  });

  it('reindex reproduces the same dedupe decision as normal ingest (regression: reindex used to drop harness/session_id)', async () => {
    const blocksBefore = await indexDbFor(testEnv, CC_SESSION_ID).prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ n: number }>();

    const res = await SELF.fetch(`${API}/api/v1/admin/reindex`, {
      method: 'POST',
      headers: { 'x-dev-machine': 'testbox-wsl', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    await drainQueue();

    const states = await testEnv.DB.prepare(
      'SELECT machine_id, parse_state FROM files WHERE session_id = ?1 ORDER BY machine_id',
    )
      .bind(CC_SESSION_ID)
      .all<{ machine_id: string; parse_state: string }>();
    const byMachine = Object.fromEntries(states.results.map((r) => [r.machine_id, r.parse_state]));
    expect(Object.values(byMachine).filter((s) => s === 'parsed')).toHaveLength(1);
    expect(Object.values(byMachine).filter((s) => s === 'superseded')).toHaveLength(1);
    expect(byMachine['testbox-wsl']).toBe('parsed');
    expect(byMachine['testbox-win']).toBe('superseded');

    const sessionCount = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ n: number }>();
    expect(sessionCount!.n).toBe(1);

    const blocksAfter = await indexDbFor(testEnv, CC_SESSION_ID).prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(CC_SESSION_ID)
      .first<{ n: number }>();
    expect(blocksAfter!.n).toBe(blocksBefore!.n);
  });

  it('serves the normalized session and raw passthrough', async () => {
    const res = await SELF.fetch(`${API}/api/v1/sessions/${CC_SESSION_ID}`, {
      headers: { 'x-dev-machine': 'testbox-wsl' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { turns: unknown[]; harness: string } };
    expect(body.session.harness).toBe('claude-code');
    expect(body.session.turns.length).toBeGreaterThanOrEqual(4);

    const raw = await SELF.fetch(`${API}/api/v1/sessions/${CC_SESSION_ID}/raw`, {
      headers: { 'x-dev-machine': 'testbox-wsl' },
    });
    expect(raw.status).toBe(200);
    expect((await raw.text()).split('\n').filter(Boolean).length).toBeGreaterThan(5);
  });

  it('rejects uploads with a wrong content hash', async () => {
    const body = new TextEncoder().encode('{"type":"user"}\n');
    const res = await SELF.fetch(
      `${API}/api/v1/files/testbox-wsl/claude-projects/${encodeURIComponent('x/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl')}`,
      {
        method: 'PUT',
        headers: {
          'x-dev-machine': 'testbox-wsl',
          'x-content-hash': `sha256:${'0'.repeat(64)}`,
          'content-length': String(body.length),
        },
        body,
      },
    );
    expect(res.status).toBe(400);
  });

  it('enforces machine identity on the upload path', async () => {
    const res = await SELF.fetch(`${API}/api/v1/files/other-machine/claude-projects/x.jsonl`, {
      method: 'PUT',
      headers: { 'x-content-hash': `sha256:${'0'.repeat(64)}`, 'content-length': '1' },
      body: 'x',
    });
    expect(res.status).toBe(401);
  });
});

describe('canonical selection ignores an errored copy (regression: an errored preferred-priority copy used to win, superseding a good duplicate unparsed)', () => {
  const CANON_SESSION_ID = '66666666-7777-4444-8444-999999999999';
  const CONTENT = [
    ccUserLine({ uuid: 'canon-u1', text: 'canonical selection test' }),
    ccAssistantLine({ uuid: 'canon-a1', parentUuid: 'canon-u1', text: 'canonical selection response' }),
  ].join('\n');

  beforeAll(async () => {
    // Lower priority number wins ties — machine A would normally beat machine B — but A's copy
    // will end up errored, so B must win despite its worse (higher) priority number.
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
    ]);
  });

  it('a valid duplicate from a worse-priority machine becomes canonical and parses when the better-priority copy is errored', async () => {
    // Machine A uploads first; its R2 object is deleted before the queue ever delivers it, so
    // its one and only parse attempt genuinely fails with r2_object_missing (parse_state='error'),
    // mirroring a permanently-failed copy after retries are exhausted.
    const resA = await putFile('canon-a', 'claude-projects', `demo-a/${CANON_SESSION_ID}.jsonl`, CONTENT);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/canon-a/claude-projects/demo-a/${CANON_SESSION_ID}.jsonl`;
    await testEnv.RAW.delete(r2KeyA);
    await drainQueue();

    const rowA1 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowA1?.parse_state).toBe('error');

    // Machine B uploads a valid duplicate of the same session.
    const resB = await putFile('canon-b', 'claude-projects', `demo-b/${CANON_SESSION_ID}.jsonl`, CONTENT);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    await drainQueue();

    const rowB = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB?.parse_state).toBe('parsed');

    const session = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(CANON_SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(session?.canonical_file_id).toBe(fileIdB);
    expect(session?.index_state).toBe('ready');

    // A retry of A's message (Cloudflare Queues would redeliver it automatically up to
    // max_retries) now sees B as the non-errored canonical and marks A superseded — chooseCanonical
    // runs before the R2 fetch, so this doesn't depend on A's (deleted) object at all.
    await deliverOne(fileIdA, r2KeyA);
    const rowA2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowA2?.parse_state).toBe('superseded');
  });
});

describe('canonical selection does not supersede a valid duplicate behind a still-pending preferred copy', () => {
  const CONTENT = [
    ccUserLine({ uuid: 'canon2-u1', text: 'pending-preferred canonical test' }),
    ccAssistantLine({ uuid: 'canon2-a1', parentUuid: 'canon2-u1', text: 'pending-preferred canonical response' }),
  ].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon2-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon2-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon2-c', 'linux', 2) ON CONFLICT (machine_id) DO UPDATE SET priority = 2",
      ),
    ]);
  });

  it('B (worse priority, delivered first) parses and indexes while A (better priority) is still pending; A catching up later supersedes B', async () => {
    const SESSION_ID = '77777777-8888-4444-8444-000000000001';

    // A is uploaded but its queue message is deliberately never delivered here — it just sits
    // 'pending', simulating the message not having run yet (not lost, just not-yet-processed).
    const resA = await putFile('canon2-a', 'claude-projects', `pend-a/${SESSION_ID}.jsonl`, CONTENT);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/canon2-a/claude-projects/pend-a/${SESSION_ID}.jsonl`;

    // B's message is delivered first (e.g. its queue consumer just happened to run sooner).
    const resB = await putFile('canon2-b', 'claude-projects', `pend-b/${SESSION_ID}.jsonl`, CONTENT);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/canon2-b/claude-projects/pend-b/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);

    // B must have parsed and indexed the session — NOT been superseded behind pending A.
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB1?.parse_state).toBe('parsed');
    const session1 = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(session1?.canonical_file_id).toBe(fileIdB);
    expect(session1?.index_state).toBe('ready');

    // A eventually delivers and parses (it "is" the preferred candidate for its own processing —
    // chooseCanonical always resolves to a file's own id when comparing against itself for the
    // best-priority slot), which supersedes B via the supersede-losers step.
    await deliverOne(fileIdA, r2KeyA);
    const rowA = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowA?.parse_state).toBe('parsed');
    const rowB2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB2?.parse_state).toBe('superseded');
    const session2 = await testEnv.DB.prepare('SELECT canonical_file_id FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number }>();
    expect(session2?.canonical_file_id).toBe(fileIdA);
  });

  it('A pending-then-error, B already indexed: the session stays indexed (index_state stays ready, not clobbered to error)', async () => {
    const SESSION_ID = '77777777-8888-4444-8444-000000000002';

    const resA = await putFile('canon2-a', 'claude-projects', `pend2-a/${SESSION_ID}.jsonl`, CONTENT);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/canon2-a/claude-projects/pend2-a/${SESSION_ID}.jsonl`;

    const resB = await putFile('canon2-b', 'claude-projects', `pend2-b/${SESSION_ID}.jsonl`, CONTENT);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/canon2-b/claude-projects/pend2-b/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);

    const session1 = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(session1?.canonical_file_id).toBe(fileIdB);
    expect(session1?.index_state).toBe('ready');

    // A's R2 object is gone by the time its (still-pending) message finally delivers — it fails,
    // but it was never the session's actual canonical (B already is), so the session must not
    // be marked index_state='error' over A's unrelated failure.
    await testEnv.RAW.delete(r2KeyA);
    await deliverOne(fileIdA, r2KeyA);

    const rowA = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowA?.parse_state).toBe('error');

    const session2 = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(session2?.canonical_file_id).toBe(fileIdB);
    expect(session2?.index_state).toBe('ready');
  });

  it('A pending (best priority), B parsed and canonical (worse priority), C (worst priority) delivers: C is superseded behind B, not the other way around (regression: the post-parse recheck compared against chooseCanonical\'s single preferred row, which can be the still-pending A, masking the already-proven B)', async () => {
    const SESSION_ID = '77777777-8888-4444-8444-000000000003';

    // A (best priority) is uploaded but never delivered — stays 'pending' throughout this test.
    const resA = await putFile('canon2-a', 'claude-projects', `pend3-a/${SESSION_ID}.jsonl`, CONTENT);
    expect(resA.status).toBe(201);

    // B (worse priority than A, better than C) delivers and parses — becomes canonical.
    const resB = await putFile('canon2-b', 'claude-projects', `pend3-b/${SESSION_ID}.jsonl`, CONTENT);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/canon2-b/claude-projects/pend3-b/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB1?.parse_state).toBe('parsed');
    const session1 = await testEnv.DB.prepare('SELECT canonical_file_id FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number }>();
    expect(session1?.canonical_file_id).toBe(fileIdB);

    // C (worst priority) delivers. chooseCanonical's single preferred row is still-pending A —
    // a naive `.parseState === 'parsed'` check on THAT row would see 'pending' and wrongly let C
    // through to writeSession(), clobbering B. The fix must instead notice that B (an actually
    // PARSED row) already outranks C and supersede C on the spot.
    const resC = await putFile('canon2-c', 'claude-projects', `pend3-c/${SESSION_ID}.jsonl`, CONTENT);
    expect(resC.status).toBe(201);
    const fileIdC = ((await resC.json()) as { file_id: number }).file_id;
    const r2KeyC = `raw/canon2-c/claude-projects/pend3-c/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdC, r2KeyC);

    const rowC = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdC)
      .first<{ parse_state: string }>();
    expect(rowC?.parse_state).toBe('superseded');

    const rowB2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB2?.parse_state).toBe('parsed'); // untouched — B stays canonical

    const session2 = await testEnv.DB.prepare('SELECT canonical_file_id FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number }>();
    expect(session2?.canonical_file_id).toBe(fileIdB); // session content unchanged
  });
});

describe('canonical selection recheck guards against a concurrent-write race (queue max_concurrency > 1)', () => {
  const CONTENT = [
    ccUserLine({ uuid: 'canon3-u1', text: 'concurrent race canonical test' }),
    ccAssistantLine({ uuid: 'canon3-a1', parentUuid: 'canon3-u1', text: 'concurrent race canonical response' }),
  ].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon3-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('canon3-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
    ]);
  });

  it('a worse-priority copy whose pre-parse check already passed must not clobber canonical once the preferred copy finishes first', async () => {
    const SESSION_ID = '99999999-0000-4444-8444-000000000001';

    const resA = await putFile('canon3-a', 'claude-projects', `race-a/${SESSION_ID}.jsonl`, CONTENT);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/canon3-a/claude-projects/race-a/${SESSION_ID}.jsonl`;

    const resB = await putFile('canon3-b', 'claude-projects', `race-b/${SESSION_ID}.jsonl`, CONTENT);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/canon3-b/claude-projects/race-b/${SESSION_ID}.jsonl`;

    // Hold B's R2 fetch open — this happens right after B's pre-parse canonical check (which
    // passes, since A is still 'pending' at that point) but before B has parsed or written
    // anything. While B is blocked there, drive A to full completion. This deterministically
    // reproduces the interleaving a real concurrent consumer (max_concurrency: 2) can hit,
    // without depending on real scheduler timing.
    const originalGet = testEnv.RAW.get.bind(testEnv.RAW);
    let releaseB!: () => void;
    const bHeld = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const getSpy = vi.spyOn(testEnv.RAW, 'get').mockImplementation(async (key: unknown, ...rest: unknown[]) => {
      if (key === r2KeyB) await bHeld;
      return originalGet(key as string, ...(rest as []));
    });

    const bPromise = deliverOne(fileIdB, r2KeyB);
    await deliverOne(fileIdA, r2KeyA);

    const rowAMid = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowAMid?.parse_state).toBe('parsed');
    const sessionMid = await testEnv.DB.prepare('SELECT canonical_file_id FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number }>();
    expect(sessionMid?.canonical_file_id).toBe(fileIdA);

    releaseB();
    await bPromise;
    getSpy.mockRestore();

    // B's post-parse recheck must have caught A already being the parsed, better-priority
    // canonical, and discarded B's write instead of overwriting the session.
    const rowB = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB?.parse_state).toBe('superseded');

    const sessionFinal = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionFinal?.canonical_file_id).toBe(fileIdA);
    expect(sessionFinal?.index_state).toBe('ready');
  });
});

describe('a zero-turn parse (every line malformed) never becomes canonical over a valid duplicate', () => {
  const GARBAGE_CONTENT = ['not valid json at all {{{', 'still garbage ]]] not json', 'more garbage ###'].join('\n');
  const VALID_CONTENT = [
    ccUserLine({ uuid: 'garbage-u1', text: 'zero-turn canonical test' }),
    ccAssistantLine({ uuid: 'garbage-a1', parentUuid: 'garbage-u1', text: 'zero-turn canonical response' }),
  ].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('garbage-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('garbage-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
    ]);
  });

  it('the garbage copy is marked error (not parsed) and the lower-priority valid duplicate becomes/stays canonical', async () => {
    const SESSION_ID = '11111111-2222-4444-8444-000000000099';

    const resA = await putFile('garbage-a', 'claude-projects', `garbage-a/${SESSION_ID}.jsonl`, GARBAGE_CONTENT);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/garbage-a/claude-projects/garbage-a/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdA, r2KeyA);

    const rowA = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowA?.parse_state).toBe('error');
    const sessionAfterA = await testEnv.DB.prepare('SELECT session_id FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first();
    expect(sessionAfterA).toBeNull(); // nothing indexable was ever written

    const resB = await putFile('garbage-b', 'claude-projects', `valid-b/${SESSION_ID}.jsonl`, VALID_CONTENT);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/garbage-b/claude-projects/valid-b/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);

    const rowB = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB?.parse_state).toBe('parsed');
    const session = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(session?.canonical_file_id).toBe(fileIdB);
    expect(session?.index_state).toBe('ready');
  });
});

describe('a stale parse message (content_hash no longer matches) does not mark the row parsed for content it did not parse', () => {
  it('the stale message is a no-op on the files row; the fresh message parses normally', async () => {
    const SESSION_ID = '22222222-3333-4444-8444-000000000001';
    const relpath = `stale-hash-demo/${SESSION_ID}.jsonl`;
    const CONTENT_OLD = [
      ccUserLine({ uuid: 'stale-u1', text: 'first version of the content' }),
      ccAssistantLine({ uuid: 'stale-a1', parentUuid: 'stale-u1', text: 'first version response' }),
    ].join('\n');
    const CONTENT_NEW = [
      ccUserLine({ uuid: 'stale-u2', text: 'second, newer version of the content' }),
      ccAssistantLine({ uuid: 'stale-a2', parentUuid: 'stale-u2', text: 'second version response' }),
    ].join('\n');

    const resOld = await putFile('stalehash', 'claude-projects', relpath, CONTENT_OLD);
    expect(resOld.status).toBe(201);
    const fileId = ((await resOld.json()) as { file_id: number }).file_id;
    const oldHash = await sha256Hex(new TextEncoder().encode(CONTENT_OLD));
    const r2Key = `raw/stalehash/claude-projects/${relpath}`;

    // Re-upload the SAME (machine, store, relpath) with different content — same files row, new
    // hash, new R2 bytes. The row is 'pending' again, now for the NEW content.
    const resNew = await putFile('stalehash', 'claude-projects', relpath, CONTENT_NEW);
    expect(resNew.status).toBe(201);
    const newHash = await sha256Hex(new TextEncoder().encode(CONTENT_NEW));
    const rowAfterReupload = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileId)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowAfterReupload?.parse_state).toBe('pending');
    expect(rowAfterReupload?.content_hash).toBe(newHash);

    // Deliver the STALE message — as if it had been enqueued for the OLD upload and only now
    // reaches the consumer, after the re-upload already changed the row's content_hash.
    await deliverOne(fileId, r2Key, oldHash);
    const rowAfterStale = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileId)
      .first<{ parse_state: string }>();
    expect(rowAfterStale?.parse_state).toBe('pending'); // untouched — not misleadingly marked 'parsed'

    // Deliver the FRESH message — hash matches, parses normally.
    await deliverOne(fileId, r2Key, newHash);
    const rowAfterFresh = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileId)
      .first<{ parse_state: string }>();
    expect(rowAfterFresh?.parse_state).toBe('parsed');
  });
});

describe('a canonical file reparsed to zero turns clears the stale index and recovers via a duplicate', () => {
  const SESSION_ID = '33333333-4444-4444-8444-000000000001';
  const CONTENT_VALID_A = [
    ccUserLine({ uuid: 'recover-u1', text: 'unique-marker-alpha searchable content' }),
    ccAssistantLine({ uuid: 'recover-a1', parentUuid: 'recover-u1', text: 'unique-marker-alpha response' }),
  ].join('\n');
  const CONTENT_VALID_B = [
    ccUserLine({ uuid: 'recover-u2', text: 'unique-marker-alpha searchable content from B' }),
    ccAssistantLine({ uuid: 'recover-a2', parentUuid: 'recover-u2', text: 'unique-marker-alpha response from B' }),
  ].join('\n');
  const CONTENT_GARBAGE = ['not valid json at all {{{', 'still garbage ]]] not json'].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('recover-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('recover-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
    ]);
  });

  it('canonical A goes to garbage: old blocks/FTS/usage are cleared, index_state=error, and the re-enqueued duplicate B recovers the session', async () => {
    const resA = await putFile('recover-a', 'claude-projects', `recover-a-path/${SESSION_ID}.jsonl`, CONTENT_VALID_A);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/recover-a/claude-projects/recover-a-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdA, r2KeyA);

    const sessionAfterA = await testEnv.DB.prepare('SELECT canonical_file_id, index_state, first_interaction_title FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string; first_interaction_title: string | null }>();
    expect(sessionAfterA?.canonical_file_id).toBe(fileIdA);
    expect(sessionAfterA?.index_state).toBe('ready');
    expect(sessionAfterA?.first_interaction_title).toBe('unique-marker-alpha searchable content');

    // Confirm the original content is actually searchable before we blow it away.
    const searchBefore = await SELF.fetch(`${API}/api/v1/search?q=unique-marker-alpha`, {
      headers: { 'x-dev-machine': 'recover-a' },
    });
    const bodyBefore = (await searchBefore.json()) as { hits: Array<{ session_id: string }> };
    expect(bodyBefore.hits.some((h) => h.session_id === SESSION_ID)).toBe(true);
    // A's one assistant turn is a usage row, and the write path recorded it in the session's cost
    // subtotal. Pinned here so the post-garbage assertion below is proving a WIPE, not a default.
    const costBefore = await testEnv.DB.prepare('SELECT cost_calls FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ cost_calls: number }>();
    expect(costBefore?.cost_calls).toBe(1);

    // A lower-priority duplicate exists too — it loses to A (already canonical+parsed) and gets
    // superseded, but it's still a valid parseable copy sitting in the wings.
    const resB = await putFile('recover-b', 'claude-projects', `recover-b-path/${SESSION_ID}.jsonl`, CONTENT_VALID_B);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/recover-b/claude-projects/recover-b-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowB1?.parse_state).toBe('superseded');

    const sendSpy = vi.spyOn(testEnv.PARSE_QUEUE, 'send');

    // The canonical file A gets re-uploaded as garbage.
    const resGarbage = await putFile('recover-a', 'claude-projects', `recover-a-path/${SESSION_ID}.jsonl`, CONTENT_GARBAGE);
    expect(resGarbage.status).toBe(201);
    await deliverOne(fileIdA, r2KeyA);

    const rowA = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string }>();
    expect(rowA?.parse_state).toBe('error');

    const sessionAfterGarbage = await testEnv.DB.prepare('SELECT canonical_file_id, index_state, title, first_interaction_title FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string; title: string | null; first_interaction_title: string | null }>();
    expect(sessionAfterGarbage?.index_state).toBe('error');
    expect(sessionAfterGarbage?.canonical_file_id).toBe(fileIdA); // kept so raw access still resolves
    // Both stored and derived titles came from the old bytes; neither may keep stale search hits.
    expect(sessionAfterGarbage?.title).toBe(null);
    expect(sessionAfterGarbage?.first_interaction_title).toBe(null);

    const blocksLeft = await indexDbFor(testEnv, SESSION_ID).prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ n: number }>();
    expect(blocksLeft?.n).toBe(0);

    // The clear batch deleted the usage rows; the stored subtotal is a cache of them and must go
    // with them, in the same batch. Left behind, the session list would keep sorting this session
    // by the cost of an index that no longer exists — 0/NULL is what "no usage rows" means.
    const usageLeft = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ n: number }>();
    expect(usageLeft?.n).toBe(0);
    const costAfterGarbage = await testEnv.DB.prepare('SELECT cost_usd, cost_calls, cost_priced_calls FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ cost_usd: number | null; cost_calls: number; cost_priced_calls: number }>();
    expect(costAfterGarbage, 'the cleared session kept the cost subtotal of its deleted usage rows').toEqual({
      cost_usd: null,
      cost_calls: 0,
      cost_priced_calls: 0,
    });

    const searchAfterGarbage = await SELF.fetch(`${API}/api/v1/search?q=unique-marker-alpha`, {
      headers: { 'x-dev-machine': 'recover-a' },
    });
    const bodyAfterGarbage = (await searchAfterGarbage.json()) as { hits: Array<{ session_id: string }> };
    expect(bodyAfterGarbage.hits.some((h) => h.session_id === SESSION_ID)).toBe(false);

    // Raw access still resolves — it just now serves the (garbage) current bytes.
    const rawAfterGarbage = await SELF.fetch(`${API}/api/v1/sessions/${SESSION_ID}/raw`, {
      headers: { 'x-dev-machine': 'recover-a' },
    });
    expect(rawAfterGarbage.status).toBe(200);

    // The recovery machinery should have automatically enqueued B's parse.
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdB, reason: 'recover' }));
    sendSpy.mockRestore();

    // Deliver that recovery message ourselves (the test harness doesn't auto-drain sends).
    await deliverOne(fileIdB, r2KeyB, rowB1!.content_hash);

    const rowB2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB2?.parse_state).toBe('parsed');

    const sessionRecovered = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionRecovered?.canonical_file_id).toBe(fileIdB);
    expect(sessionRecovered?.index_state).toBe('ready');
  });
});

describe('a canonical parse that throws (not just zero-turn) also recovers via a duplicate', () => {
  const SESSION_ID = '44444444-5555-4444-8444-000000000001';
  const CONTENT_VALID_A = [
    ccUserLine({ uuid: 'throwrecover-u1', text: 'unique-marker-beta searchable content' }),
    ccAssistantLine({ uuid: 'throwrecover-a1', parentUuid: 'throwrecover-u1', text: 'unique-marker-beta response' }),
  ].join('\n');
  const CONTENT_VALID_B = [
    ccUserLine({ uuid: 'throwrecover-u2', text: 'unique-marker-beta searchable content from B' }),
    ccAssistantLine({ uuid: 'throwrecover-a2', parentUuid: 'throwrecover-u2', text: 'unique-marker-beta response from B' }),
  ].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('throwrecover-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('throwrecover-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
    ]);
  });

  it("canonical A's R2 object goes missing: the catch path errors the session and automatically re-enqueues superseded duplicate B, which recovers it", async () => {
    const resA = await putFile('throwrecover-a', 'claude-projects', `throwrecover-a-path/${SESSION_ID}.jsonl`, CONTENT_VALID_A);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/throwrecover-a/claude-projects/throwrecover-a-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdA, r2KeyA);

    const sessionAfterA = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionAfterA?.canonical_file_id).toBe(fileIdA);
    expect(sessionAfterA?.index_state).toBe('ready');

    const resB = await putFile('throwrecover-b', 'claude-projects', `throwrecover-b-path/${SESSION_ID}.jsonl`, CONTENT_VALID_B);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/throwrecover-b/claude-projects/throwrecover-b-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowB1?.parse_state).toBe('superseded'); // A was already canonical+parsed

    const sendSpy = vi.spyOn(testEnv.PARSE_QUEUE, 'send');

    // Simulate loss of the canonical's backing R2 object — its next parse attempt throws
    // r2_object_missing instead of producing a zero-turn parse.
    await testEnv.RAW.delete(r2KeyA);
    await deliverOne(fileIdA, r2KeyA);

    const rowA = await testEnv.DB.prepare('SELECT parse_state, parse_error FROM files WHERE id = ?1')
      .bind(fileIdA)
      .first<{ parse_state: string; parse_error: string | null }>();
    expect(rowA?.parse_state).toBe('error');
    expect(rowA?.parse_error).toContain('r2_object_missing');

    const sessionAfterThrow = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionAfterThrow?.index_state).toBe('error');
    expect(sessionAfterThrow?.canonical_file_id).toBe(fileIdA); // kept — old rows are the only surviving trace

    // The catch path should have automatically enqueued B's parse.
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdB, reason: 'recover' }));
    sendSpy.mockRestore();

    // Deliver that recovery message ourselves (the test harness doesn't auto-drain sends).
    await deliverOne(fileIdB, r2KeyB, rowB1!.content_hash);

    const rowB2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB2?.parse_state).toBe('parsed');

    const sessionRecovered = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionRecovered?.canonical_file_id).toBe(fileIdB);
    expect(sessionRecovered?.index_state).toBe('ready');
  });
});

describe('a recovery chain continues past a second failure (regression: canonical_file_id still points at the ORIGINAL failed file while a kicked duplicate is being recovery-parsed, so that duplicate throwing too made the guarded UPDATE match nothing and silently stopped the chain)', () => {
  const SESSION_ID = '44444444-5555-4444-8444-000000000002';
  const CONTENT_A = [
    ccUserLine({ uuid: 'chain-u1', text: 'unique-marker-chain searchable content from A' }),
    ccAssistantLine({ uuid: 'chain-a1', parentUuid: 'chain-u1', text: 'unique-marker-chain response from A' }),
  ].join('\n');
  const CONTENT_B = [
    ccUserLine({ uuid: 'chain-u2', text: 'unique-marker-chain searchable content from B' }),
    ccAssistantLine({ uuid: 'chain-a2', parentUuid: 'chain-u2', text: 'unique-marker-chain response from B' }),
  ].join('\n');
  const CONTENT_C = [
    ccUserLine({ uuid: 'chain-u3', text: 'unique-marker-chain searchable content from C' }),
    ccAssistantLine({ uuid: 'chain-a3', parentUuid: 'chain-u3', text: 'unique-marker-chain response from C' }),
  ].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('chain-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('chain-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('chain-c', 'linux', 2) ON CONFLICT (machine_id) DO UPDATE SET priority = 2",
      ),
    ]);
  });

  it('canonical A fails, kicked duplicate B ALSO fails (its object is also missing) → the chain continues to a third copy C, which recovers the session', async () => {
    const resA = await putFile('chain-a', 'claude-projects', `chain-a-path/${SESSION_ID}.jsonl`, CONTENT_A);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/chain-a/claude-projects/chain-a-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdA, r2KeyA);

    const resB = await putFile('chain-b', 'claude-projects', `chain-b-path/${SESSION_ID}.jsonl`, CONTENT_B);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/chain-b/claude-projects/chain-b-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowB1?.parse_state).toBe('superseded'); // A (priority 0) beat B (priority 1)

    const resC = await putFile('chain-c', 'claude-projects', `chain-c-path/${SESSION_ID}.jsonl`, CONTENT_C);
    expect(resC.status).toBe(201);
    const fileIdC = ((await resC.json()) as { file_id: number }).file_id;
    const r2KeyC = `raw/chain-c/claude-projects/chain-c-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdC, r2KeyC);
    const rowC1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdC)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowC1?.parse_state).toBe('superseded'); // A (priority 0) beat C (priority 2) too

    // Canonical A's R2 object goes missing — its next parse throws, errors the session, and
    // kicks the best other candidate. Between B (priority 1) and C (priority 2), B is preferred.
    const sendSpyA = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    await testEnv.RAW.delete(r2KeyA);
    await deliverOne(fileIdA, r2KeyA);
    expect(sendSpyA).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdB, reason: 'recover' }));
    sendSpyA.mockRestore();

    const sessionAfterA = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionAfterA?.index_state).toBe('error');
    expect(sessionAfterA?.canonical_file_id).toBe(fileIdA); // untouched — B's recovery hasn't run yet

    // B's object is ALSO missing — its recovery-parse attempt throws too. canonical_file_id
    // still points at A (never got to update it), so the guarded UPDATE alone would match
    // nothing here; the reason: 'recover' fallback is what keeps the chain going to C.
    const sendSpyB = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    await testEnv.RAW.delete(r2KeyB);
    await deliverOne(fileIdB, r2KeyB, rowB1!.content_hash, 'recover');

    const rowB2 = await testEnv.DB.prepare('SELECT parse_state, parse_error FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string; parse_error: string | null }>();
    expect(rowB2?.parse_state).toBe('error');
    expect(rowB2?.parse_error).toContain('r2_object_missing');

    expect(sendSpyB).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdC, reason: 'recover' }));
    sendSpyB.mockRestore();

    // C is still intact — deliver its recovery message and the session should fully recover.
    await deliverOne(fileIdC, r2KeyC, rowC1!.content_hash, 'recover');

    const rowC2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdC)
      .first<{ parse_state: string }>();
    expect(rowC2?.parse_state).toBe('parsed');

    const sessionRecovered = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionRecovered?.canonical_file_id).toBe(fileIdC);
    expect(sessionRecovered?.index_state).toBe('ready');
  });
});

describe('a recovery chain continues past a second failure that is a zero-turn parse, not a throw', () => {
  const SESSION_ID = '44444444-5555-4444-8444-000000000003';
  const CONTENT_A = [
    ccUserLine({ uuid: 'chain2-u1', text: 'unique-marker-chain2 searchable content from A' }),
    ccAssistantLine({ uuid: 'chain2-a1', parentUuid: 'chain2-u1', text: 'unique-marker-chain2 response from A' }),
  ].join('\n');
  const CONTENT_B = [
    ccUserLine({ uuid: 'chain2-u2', text: 'unique-marker-chain2 searchable content from B' }),
    ccAssistantLine({ uuid: 'chain2-a2', parentUuid: 'chain2-u2', text: 'unique-marker-chain2 response from B' }),
  ].join('\n');
  const CONTENT_C = [
    ccUserLine({ uuid: 'chain2-u3', text: 'unique-marker-chain2 searchable content from C' }),
    ccAssistantLine({ uuid: 'chain2-a3', parentUuid: 'chain2-u3', text: 'unique-marker-chain2 response from C' }),
  ].join('\n');
  const GARBAGE_CONTENT = ['not valid json at all {{{', 'still garbage ]]] not json'].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('chain2-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('chain2-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('chain2-c', 'linux', 2) ON CONFLICT (machine_id) DO UPDATE SET priority = 2",
      ),
    ]);
  });

  it('canonical A fails (throws), kicks B; B parses to ZERO TURNS instead of throwing → the chain continues to C, which recovers the session', async () => {
    const resA = await putFile('chain2-a', 'claude-projects', `chain2-a-path/${SESSION_ID}.jsonl`, CONTENT_A);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/chain2-a/claude-projects/chain2-a-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdA, r2KeyA);

    const resB = await putFile('chain2-b', 'claude-projects', `chain2-b-path/${SESSION_ID}.jsonl`, CONTENT_B);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/chain2-b/claude-projects/chain2-b-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowB1?.parse_state).toBe('superseded'); // A (priority 0) beat B (priority 1)

    const resC = await putFile('chain2-c', 'claude-projects', `chain2-c-path/${SESSION_ID}.jsonl`, CONTENT_C);
    expect(resC.status).toBe(201);
    const fileIdC = ((await resC.json()) as { file_id: number }).file_id;
    const r2KeyC = `raw/chain2-c/claude-projects/chain2-c-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdC, r2KeyC);
    const rowC1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdC)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowC1?.parse_state).toBe('superseded'); // A (priority 0) beat C (priority 2) too

    // Canonical A's R2 object goes missing — throws, errors the session, and kicks the best
    // other candidate. Between B (priority 1) and C (priority 2), B is preferred.
    const sendSpyA = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    await testEnv.RAW.delete(r2KeyA);
    await deliverOne(fileIdA, r2KeyA);
    expect(sendSpyA).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdB, reason: 'recover' }));
    sendSpyA.mockRestore();

    // Corrupt B's R2 object with garbage bytes WITHOUT touching its D1 row — content_hash stays
    // the original valid one, so redelivering the recovery message (which carries that same
    // hash) passes markParsed's guard and reaches the ZERO-TURN branch instead of throwing.
    const sendSpyB = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    await testEnv.RAW.put(r2KeyB, new TextEncoder().encode(GARBAGE_CONTENT));
    await deliverOne(fileIdB, r2KeyB, rowB1!.content_hash, 'recover');

    const rowB2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB2?.parse_state).toBe('error'); // every line malformed, not a throw

    // B's zero-turn parse did NOT match the canonical guard (canonical_file_id is still A), but
    // since it was itself a 'recover'-reason message, the chain must continue to C anyway.
    expect(sendSpyB).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdC, reason: 'recover' }));
    sendSpyB.mockRestore();

    // C is still intact — deliver its recovery message and the session should fully recover.
    await deliverOne(fileIdC, r2KeyC, rowC1!.content_hash, 'recover');

    const rowC2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdC)
      .first<{ parse_state: string }>();
    expect(rowC2?.parse_state).toBe('parsed');

    const sessionRecovered = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(sessionRecovered?.canonical_file_id).toBe(fileIdC);
    expect(sessionRecovered?.index_state).toBe('ready');
  });
});

describe('a recovery kick leaves the candidate pending, not terminal, so a dropped recover message is self-healed by files/check', () => {
  const SESSION_ID = '55555555-6666-4444-8444-000000000009';
  const CONTENT_A = [
    ccUserLine({ uuid: 'kick-u1', text: 'unique-marker-kick searchable content from A' }),
    ccAssistantLine({ uuid: 'kick-a1', parentUuid: 'kick-u1', text: 'unique-marker-kick response from A' }),
  ].join('\n');
  const CONTENT_B = [
    ccUserLine({ uuid: 'kick-u2', text: 'unique-marker-kick searchable content from B' }),
    ccAssistantLine({ uuid: 'kick-a2', parentUuid: 'kick-u2', text: 'unique-marker-kick response from B' }),
  ].join('\n');

  beforeAll(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('kick-a', 'linux', 0) ON CONFLICT (machine_id) DO UPDATE SET priority = 0",
      ),
      testEnv.DB.prepare(
        "INSERT INTO machines (machine_id, os, priority) VALUES ('kick-b', 'linux', 1) ON CONFLICT (machine_id) DO UPDATE SET priority = 1",
      ),
    ]);
  });

  it('the kicked candidate is pending BEFORE its recover message is sent; a dropped delivery is still repaired by files/check', async () => {
    const resA = await putFile('kick-a', 'claude-projects', `kick-a-path/${SESSION_ID}.jsonl`, CONTENT_A);
    expect(resA.status).toBe(201);
    const fileIdA = ((await resA.json()) as { file_id: number }).file_id;
    const r2KeyA = `raw/kick-a/claude-projects/kick-a-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdA, r2KeyA);

    const resB = await putFile('kick-b', 'claude-projects', `kick-b-path/${SESSION_ID}.jsonl`, CONTENT_B);
    expect(resB.status).toBe(201);
    const fileIdB = ((await resB.json()) as { file_id: number }).file_id;
    const r2KeyB = `raw/kick-b/claude-projects/kick-b-path/${SESSION_ID}.jsonl`;
    await deliverOne(fileIdB, r2KeyB);
    const rowB1 = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string; content_hash: string }>();
    expect(rowB1?.parse_state).toBe('superseded'); // A (priority 0) beat B (priority 1)

    // Canonical A's R2 object goes missing — its next parse throws, errors the session, and
    // kicks B (the only other candidate, currently 'superseded' — a terminal state) for recovery.
    await testEnv.RAW.delete(r2KeyA);
    await deliverOne(fileIdA, r2KeyA);

    // Regression assertion: the kick must flip B's row to 'pending' BEFORE sending its recover
    // message, not leave it at the terminal 'superseded' it was at going in. Without
    // markPendingAndEnqueue's flip, this stays 'superseded'.
    const rowB2 = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(rowB2?.parse_state).toBe('pending');

    // Simulate the recover message getting dropped/dead-lettered: never deliver it. B's owning
    // machine's periodic resync (files/check) must see a non-terminal row and re-enqueue it
    // itself — a terminal 'superseded' row would have read as "present, nothing to do" and never
    // self-healed.
    const sendSpy = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    try {
      const checkRes = await SELF.fetch(`${API}/api/v1/files/check`, {
        method: 'POST',
        headers: { 'x-dev-machine': 'kick-b', 'content-type': 'application/json' },
        body: JSON.stringify({
          files: [{ store: 'claude-projects', relpath: `kick-b-path/${SESSION_ID}.jsonl`, sha256: `sha256:${rowB1!.content_hash}` }],
        }),
      });
      expect(checkRes.status).toBe(200);
      const body = (await checkRes.json()) as { missing: Array<{ store: string; relpath: string }> };
      expect(body.missing).toHaveLength(0); // bytes present, hash matches
      expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileIdB, r2_key: r2KeyB }));
    } finally {
      sendSpy.mockRestore();
    }

    // The self-healed message actually indexes the file and recovers the session.
    await deliverOne(fileIdB, r2KeyB, rowB1!.content_hash, 'recover');
    const recovered = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1')
      .bind(fileIdB)
      .first<{ parse_state: string }>();
    expect(recovered?.parse_state).toBe('parsed');

    const session = await testEnv.DB.prepare('SELECT canonical_file_id, index_state FROM sessions WHERE session_id = ?1')
      .bind(SESSION_ID)
      .first<{ canonical_file_id: number; index_state: string }>();
    expect(session?.canonical_file_id).toBe(fileIdB);
    expect(session?.index_state).toBe('ready');
  });
});

describe('a fresh reservation is left to its cleanup owner; the heal paths do not re-enqueue it until it goes stale (round 14, reservation ownership)', () => {
  const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee1414';
  const RELPATH = `res14-path/${SID}.jsonl`;
  const CONTENT = [
    ccUserLine({ uuid: 'res14-u1', text: 'reservation-heal marker one' }),
    ccAssistantLine({ uuid: 'res14-a1', parentUuid: 'res14-u1', text: 'reservation-heal answer one' }),
  ].join('\n');

  async function stateOf(id: number): Promise<string> {
    const r = await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1').bind(id).first<{ parse_state: string }>();
    return r!.parse_state;
  }
  async function checkFilesResync(hash: string): Promise<Response> {
    return SELF.fetch(`${API}/api/v1/files/check`, {
      method: 'POST',
      headers: { 'x-dev-machine': 'res14', 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ store: 'claude-projects', relpath: RELPATH, sha256: `sha256:${hash}` }] }),
    });
  }

  it('files/check and a same-hash PUT skip a FRESH reserved row, but re-enqueue a STALE one', async () => {
    const res = await putFile('res14', 'claude-projects', RELPATH, CONTENT);
    expect(res.status).toBe(201);
    const fileId = ((await res.json()) as { file_id: number }).file_id;
    const r2Key = `raw/res14/claude-projects/${RELPATH}`;
    await deliverOne(fileId, r2Key);
    const parsed = await testEnv.DB.prepare('SELECT parse_state, content_hash FROM files WHERE id = ?1').bind(fileId).first<{ parse_state: string; content_hash: string }>();
    expect(parsed?.parse_state).toBe('parsed');
    const hash = parsed!.content_hash;

    // Flip to a FRESH reservation, exactly as the export RESERVE phase does (state + reserved_at together).
    await testEnv.DB.prepare(
      "UPDATE files SET parse_state = 'reserved', reserved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), reserved_by = 424242, reserved_reason = 'recover' WHERE id = ?1",
    ).bind(fileId).run();

    // A fresh reservation belongs to its reserving cleanup; neither heal path may re-enqueue it (an 'upload'
    // parse mid-window would escape the reserved set and lose the sessions that cleanup is about to delete).
    const spy = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    try {
      const checkRes = await checkFilesResync(hash);
      expect(checkRes.status).toBe(200);
      expect(((await checkRes.json()) as { missing: unknown[] }).missing).toHaveLength(0); // bytes present
      expect(spy).not.toHaveBeenCalled(); // fresh reservation NOT healed
      expect(await stateOf(fileId)).toBe('reserved');

      const putRes = await putFile('res14', 'claude-projects', RELPATH, CONTENT);
      const putBody = (await putRes.json()) as { status: string; requeued?: boolean };
      expect(putBody.status).toBe('unchanged');
      expect(putBody.requeued).toBe(false); // centralized gate reported the fresh reservation as NOT requeued
      expect(spy).not.toHaveBeenCalled();
      expect(await stateOf(fileId)).toBe('reserved');
    } finally {
      spy.mockRestore();
    }

    // POSITIVE CONTROL: age the reservation past the staleness threshold (a crashed cleanup). Now it is NOT a
    // live reservation, so files/check heals it exactly like a 'pending' row — flips to 'pending' + re-enqueues.
    await testEnv.DB.prepare("UPDATE files SET reserved_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1").bind(fileId).run();
    const spy2 = vi.spyOn(testEnv.PARSE_QUEUE, 'send');
    try {
      const checkRes2 = await checkFilesResync(hash);
      expect(checkRes2.status).toBe(200);
      expect(spy2).toHaveBeenCalledWith(expect.objectContaining({ file_id: fileId, r2_key: r2Key, reason: 'recover' }));
      expect(await stateOf(fileId)).toBe('pending'); // stale reservation healed like any non-terminal row
      const healed = await testEnv.DB.prepare('SELECT reserved_by, reserved_reason FROM files WHERE id = ?1')
        .bind(fileId)
        .first<{ reserved_by: number | null; reserved_reason: string | null }>();
      expect(healed).toEqual({ reserved_by: null, reserved_reason: null });
    } finally {
      spy2.mockRestore();
    }
  });
});

// The collector re-uploads a session file every scan while the session is still being appended to
// (15-minute cadence, see collector/src/agent_collector), and each re-upload re-parses and REWRITES
// the whole session — every prior block deleted and re-inserted verbatim, in blocks and in the FTS
// shadow tables. D1 bills rows written, so that redundant rewrite is the dominant write cost of an
// active session. Nothing on the D1 side attributes it: the GraphQL analytics API reports only an
// account-wide daily rowsWritten total. writeSession therefore emits hub.d1.write_cost per session
// write; this test pins the fields the cost analysis depends on — that a grow-then-reparse is
// labelled 'rewrite' and reports the prior blocks it needlessly rewrote.
describe('hub.d1.write_cost telemetry', () => {
  const GROW_SESSION = '99999999-8888-4777-8666-555555555555';
  const relpath = `-home-tester-src-demo/${GROW_SESSION}.jsonl`;

  /** A properly parent-chained transcript: each turn's uuid links to the previous one, the way a real
   * session file grows. Reusing one uuid across turns makes the parser re-parent the tail whenever a
   * line is appended, which is a genuine divergence — and would test the fixture, not the writer. */
  function chained(sessionId: string, turns: number): string {
    const lines: string[] = [];
    for (let i = 0; i < turns; i++) {
      const user = JSON.parse(
        ccUserLine({ uuid: `${sessionId}-u${i}`, parentUuid: i === 0 ? null : `${sessionId}-a${i - 1}`, text: `question ${i}` }),
      ) as { sessionId: string };
      user.sessionId = sessionId;
      lines.push(JSON.stringify(user));
      const assistant = JSON.parse(
        ccAssistantLine({ uuid: `${sessionId}-a${i}`, parentUuid: `${sessionId}-u${i}`, text: `answer ${i}` }),
      ) as { sessionId: string };
      assistant.sessionId = sessionId;
      lines.push(JSON.stringify(assistant));
    }
    return lines.join('\n');
  }

  function sessionOfLength(turns: number): string {
    return chained(GROW_SESSION, turns);
  }

  function captureLogs() {
    const events: Array<Record<string, unknown>> = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      try {
        events.push(JSON.parse(line));
      } catch {
        /* non-JSON log line, ignore */
      }
    });
    return events;
  }

  function writeCosts(events: Array<Record<string, unknown>>) {
    return events.filter((e) => e.event === 'hub.d1.write_cost' && e.session === GROW_SESSION);
  }

  it('retains the stored prefix when the file only grew, rewriting just the boundary block', async () => {
    const first = captureLogs();
    expect((await putFile('testbox-wsl', 'claude-projects', relpath, sessionOfLength(3))).status).toBe(201);
    await drainQueue();
    const initial = writeCosts(first)[0];
    vi.restoreAllMocks();

    expect(initial).toBeTruthy();
    expect(initial!.write_kind).toBe('initial');
    expect(initial!.outcome).toBe('ok');
    expect(initial!.retained_blocks).toBe(0);
    expect(initial!.prior_blocks).toBe(0);
    expect(initial!.prior_usage).toBe(0);
    const initialBlocks = initial!.blocks as number;
    expect(initialBlocks).toBeGreaterThan(0);

    // The session grows by 2 turns and the whole file is re-uploaded, exactly as the collector does.
    const second = captureLogs();
    expect((await putFile('testbox-wsl', 'claude-projects', relpath, sessionOfLength(5))).status).toBe(201);
    await drainQueue();
    const append = writeCosts(second)[0];
    vi.restoreAllMocks();

    expect(append).toBeTruthy();
    expect(append!.outcome).toBe('ok');
    // 'partial', not 'append': a JSONL file's last line carries no trailing newline, so appending to
    // the file grows that final block's byte_len by one. Exactly one stored block therefore diverges
    // and is rewritten — every earlier one is retained.
    expect(append!.write_kind).toBe('partial');
    expect(append!.retained_blocks).toBe(initialBlocks - 1);
    expect(append!.prior_blocks).toBe(1);
    expect(append!.appended_blocks).toBe((append!.blocks as number) - initialBlocks + 1);

    // The point of the exercise: adding two turns to a 3-turn session costs a fraction of rewriting it.
    expect(append!.rows_written as number).toBeLessThan(initial!.rows_written as number);

    // And the index is correct, not merely cheap: every block present exactly once, old and new alike.
    const rows = await indexDbFor(testEnv, GROW_SESSION).prepare(
      'SELECT COUNT(*) AS n, COUNT(DISTINCT turn_index || ":" || block_index) AS distinct_positions FROM blocks WHERE session_id = ?1',
    )
      .bind(GROW_SESSION)
      .first<{ n: number; distinct_positions: number }>();
    expect(rows!.n).toBe(append!.blocks);
    expect(rows!.distinct_positions).toBe(append!.blocks);
    for (const needle of ['question 0', 'question 4']) {
      const hit = await indexDbFor(testEnv, GROW_SESSION).prepare(
        'SELECT COUNT(*) AS n FROM blocks_fts JOIN blocks ON blocks.id = blocks_fts.rowid WHERE blocks_fts MATCH ?1 AND blocks.session_id = ?2',
      )
        .bind(`"${needle}"`, GROW_SESSION)
        .first<{ n: number }>();
      expect(hit!.n).toBeGreaterThan(0);
    }
  });

  it('rewrites from the first changed block when earlier content was edited in place', async () => {
    // A re-upload is not always an append: a transcript can be edited or replaced. Identical byte
    // offsets must NOT be enough to retain a block — the row hash is what catches this.
    const EDITED = '88888888-7777-4666-8555-444444444444';
    const editedPath = `-home-tester-src-demo/${EDITED}.jsonl`;
    const original = [
      projectSessionLine(EDITED, '/home/tester/src/demo', 'aaaa'),
      projectSessionLine(EDITED, '/home/tester/src/demo', 'bbbb'),
    ].join('\n');
    // Same length, same offsets, different content in the FIRST turn.
    const edited = [
      projectSessionLine(EDITED, '/home/tester/src/demo', 'zzzz'),
      projectSessionLine(EDITED, '/home/tester/src/demo', 'bbbb'),
    ].join('\n');
    expect(original.length).toBe(edited.length);

    expect((await putFile('testbox-wsl', 'claude-projects', editedPath, original)).status).toBe(201);
    await drainQueue();

    const events = captureLogs();
    expect((await putFile('testbox-wsl', 'claude-projects', editedPath, edited)).status).toBe(201);
    await drainQueue();
    const cost = events.filter((e) => e.event === 'hub.d1.write_cost' && e.session === EDITED)[0];
    vi.restoreAllMocks();

    expect(cost).toBeTruthy();
    expect(cost!.write_kind).toBe('rewrite');
    expect(cost!.retained_blocks).toBe(0);
    expect(cost!.prior_blocks as number).toBeGreaterThan(0);

    // The stale text is gone from both the table and the search index.
    const stale = await indexDbFor(testEnv, EDITED).prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1 AND text LIKE ?2')
      .bind(EDITED, '%aaaa%')
      .first<{ n: number }>();
    expect(stale!.n).toBe(0);
    const staleFts = await indexDbFor(testEnv, EDITED).prepare(
      'SELECT COUNT(*) AS n FROM blocks_fts JOIN blocks ON blocks.id = blocks_fts.rowid WHERE blocks_fts MATCH ?1 AND blocks.session_id = ?2',
    )
      .bind('aaaa', EDITED)
      .first<{ n: number }>();
    expect(staleFts!.n).toBe(0);
  });

  it('retains nothing when stored ids do not ascend with the transcript order', async () => {
    // The divergent tail is deleted by `id > lastId`, which only removes the rows after the retained
    // prefix while blocks.id ascends with (turn_index, block_index). Nothing promises that — blocks.id
    // is an INTEGER PRIMARY KEY — and on a session where the two orders disagree, retaining a prefix
    // would leave the divergent row the delete missed AND insert a second row at its position.
    const SHUFFLED = '66666666-5555-4444-8333-222222222222';
    const shuffledPath = `-home-tester-src-demo/${SHUFFLED}.jsonl`;
    expect((await putFile('testbox-wsl', 'claude-projects', shuffledPath, chained(SHUFFLED, 3))).status).toBe(201);
    await drainQueue();

    // Renumber the session so the delete boundary splits the PREFIX instead of the tail, which a count
    // of the rows above that boundary cannot catch. A re-upload diverges on the final block (a JSONL
    // append grows its byte_len), so the prefix is everything before it: put the first block above the
    // boundary and the diverging last block below it, and exactly one row sits above `lastId` while
    // exactly one row follows the prefix — the counts agree, yet `id > lastId` deletes the retained
    // first block and strands the divergent last one.
    // The new ids sit far above every existing one so the updates cannot collide, and stay positive
    // and SQLite-plausible: an id of 0 or below would be a different, unreachable bug, since the
    // full-rewrite delete uses `id > 0` as its "retain nothing" sentinel. blocks_fts is
    // external-content and keyed by rowid, so it is rebuilt afterwards — the fixture must be a
    // consistent session, not a corrupt one.
    const indexDb = indexDbFor(testEnv, SHUFFLED);
    const stored = await indexDb.prepare(
      'SELECT id FROM blocks WHERE session_id = ?1 ORDER BY turn_index, block_index',
    )
      .bind(SHUFFLED)
      .all<{ id: number }>();
    const last = stored.results.length - 1;
    expect(last).toBeGreaterThan(1);
    const BASE = await reserveBlockIds(indexDb, 9001);
    const shuffle = (i: number) => (i === 0 ? BASE + 9000 : i === last ? BASE + 1 : BASE + 100 + i * 10);
    for (const [i, row] of stored.results.entries()) {
      await indexDb.prepare('UPDATE blocks SET id = ?2 WHERE id = ?1').bind(row.id, shuffle(i)).run();
    }
    await indexDb.prepare("INSERT INTO blocks_fts (blocks_fts) VALUES ('rebuild')").run();

    const events = captureLogs();
    expect((await putFile('testbox-wsl', 'claude-projects', shuffledPath, chained(SHUFFLED, 4))).status).toBe(201);
    await drainQueue();
    const cost = events.filter((e) => e.event === 'hub.d1.write_cost' && e.session === SHUFFLED)[0];
    vi.restoreAllMocks();

    expect(cost).toBeTruthy();
    expect(cost!.retained_blocks).toBe(0);
    expect(cost!.write_kind).toBe('rewrite');

    // What actually matters: the stale boundary row is gone, leaving one row per transcript position.
    // A retained prefix here would strand it — the delete would miss it and a second row would be
    // inserted at the same (turn_index, block_index).
    const rows = await indexDb.prepare(
      'SELECT COUNT(*) AS n, COUNT(DISTINCT turn_index || ":" || block_index) AS distinct_positions FROM blocks WHERE session_id = ?1',
    )
      .bind(SHUFFLED)
      .first<{ n: number; distinct_positions: number }>();
    expect(rows!.n).toBe(cost!.blocks);
    expect(rows!.distinct_positions).toBe(cost!.blocks);
  });

  it('labels a session that had only usage rows a rewrite, not an initial write', async () => {
    // A codex transcript of usage-only turns indexes usage rows and NO blocks. Keying write_kind off
    // the block count alone would call every one of its re-parses 'initial' while it pays the full
    // delete-and-reinsert cost of its usage rows, which rows_written already includes.
    const USAGE_ONLY = '77777777-6666-4555-8444-333333333333';
    await testEnv.DB.prepare('INSERT INTO usage (session_id, turn_index, input_tokens) VALUES (?1, 0, 5)').bind(USAGE_ONLY).run();

    const events = captureLogs();
    const line = projectSessionLine(USAGE_ONLY, '/home/tester/src/demo', 'first real content');
    expect((await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${USAGE_ONLY}.jsonl`, line)).status).toBe(201);
    await drainQueue();
    const cost = events.filter((e) => e.event === 'hub.d1.write_cost' && e.session === USAGE_ONLY)[0];
    vi.restoreAllMocks();

    expect(cost).toBeTruthy();
    expect(cost!.prior_blocks).toBe(0);
    expect(cost!.prior_usage).toBe(1);
    expect(cost!.write_kind).toBe('rewrite');
  });

  it('recovers from a write torn between committing blocks and indexing them', async () => {
    // A transient failure between a committed insert chunk and the trailing FTS insert used to leave
    // blocks the index never saw. Retaining a prefix is what makes that dangerous: those blocks match
    // the next parse exactly, so it would retain them and never index them, leaving content silently
    // unsearchable in a session marked ready. (The unconditional rewrite this replaced healed the state
    // on every retry, so the hazard arrives with retention.) Each chunk now indexes its own rows in its
    // own batch, so a torn write leaves a shorter but consistent session the next parse completes.
    //
    // NOTE for anyone reading a failure here: miniflare and real D1 diverge on the FTS 'delete' command
    // for a rowid the index never received. Real D1 no-ops (verified against sessions-index-preview:
    // the delete succeeds, integrity-check passes, the row simply stays unindexed); miniflare throws
    // SQLITE_CORRUPT_VTAB. Neither behaviour is what this test pins — it pins that the state does not
    // arise in the first place.
    const TORN = '55555555-4444-4333-8222-111111111111';
    const tornPath = `-home-tester-src-demo/${TORN}.jsonl`;
    const content = chained(TORN, 60); // > 90 statements, so the write spans several insert chunks

    const indexDb = indexDbFor(testEnv, TORN);
    const realBatch = indexDb.batch.bind(indexDb);
    let insertChunks = 0;
    const spy = vi.spyOn(indexDb, 'batch').mockImplementation((stmts: D1PreparedStatement[]) => {
      const sql = (stmts[0] as unknown as { statement?: string }).statement ?? '';
      if (sql.startsWith('INSERT INTO blocks ')) {
        insertChunks++;
        if (insertChunks === 2) throw new Error('D1_ERROR: simulated torn write');
      }
      return realBatch(stmts);
    });
    try {
      expect((await putFile('testbox-wsl', 'claude-projects', tornPath, content)).status).toBe(201);
      await drainQueue();
    } finally {
      spy.mockRestore();
    }
    // POSITIVE CONTROL: the torn write really did commit a chunk before dying...
    const partial = await indexDb.prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(TORN)
      .first<{ n: number }>();
    expect(partial!.n).toBeGreaterThan(0);
    expect(partial!.n).toBeLessThan(120);
    // ...and what it did commit is INDEXED, which is the invariant that makes recovery possible.
    const partialSearchable = await indexDb.prepare(
      'SELECT COUNT(*) AS n FROM blocks_fts JOIN blocks ON blocks.id = blocks_fts.rowid WHERE blocks_fts MATCH ?1 AND blocks.session_id = ?2',
    )
      .bind('question', TORN)
      .first<{ n: number }>();
    expect(partialSearchable!.n).toBeGreaterThan(0);

    // Retry the parse, exactly as the queue would.
    const retryLogs = captureLogs();
    await testEnv.DB.prepare("UPDATE files SET parse_state = 'pending' WHERE session_id = ?1").bind(TORN).run();
    await drainQueue();
    const errors = retryLogs.filter((e) => String(e.event).includes('error'));
    vi.restoreAllMocks();

    // No SQLITE_CORRUPT_VTAB, and the session is complete and fully searchable.
    expect(errors).toEqual([]);
    const rows = await indexDb.prepare('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?1')
      .bind(TORN)
      .first<{ n: number }>();
    const searchable = await indexDb.prepare(
      'SELECT COUNT(*) AS n FROM blocks_fts JOIN blocks ON blocks.id = blocks_fts.rowid WHERE blocks_fts MATCH ?1 AND blocks.session_id = ?2',
    )
      .bind('question', TORN)
      .first<{ n: number }>();
    expect(rows!.n).toBe(120);
    expect(searchable!.n).toBe(60); // one 'question N' block per turn, every one indexed
  });

  it('refreshes usage on a retained turn when a late token_count attaches to it (codex)', async () => {
    // The codex parser folds a token_count arriving AFTER a tool-result turn into the preceding
    // assistant turn. Appending one therefore changes an earlier turn's usage while every block stays
    // byte-identical — so a usage boundary derived from the retained block prefix would keep the stale
    // row. Usage is diffed per turn for exactly this case.
    const SID = '3d1a3d1a-0000-4000-8000-abcdefabcdef';
    const relpath = `2026/07/02/rollout-2026-07-02T09-00-00-${SID}.jsonl`;
    const at = (n: number) => `2026-07-02T09:00:0${n}.000Z`;
    const meta = { timestamp: at(0), type: 'session_meta', payload: { session_id: SID, cwd: '/home/tester/src/demo', originator: 'codex-tui', cli_version: '0.150.0' } };
    const turnCtx = { timestamp: at(1), type: 'turn_context', payload: { turn_id: 't1', cwd: '/home/tester/src/demo', model: 'gpt-test-2' } };
    const userMsg = { timestamp: at(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the widget' }] } };
    const call = { timestamp: at(3), type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"command":"pytest"}', internal_chat_message_metadata_passthrough: { turn_id: 't2' } } };
    const assistantMsg = { timestamp: at(4), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }], internal_chat_message_metadata_passthrough: { turn_id: 't2' } } };
    const output = { timestamp: at(5), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: '1 passed', internal_chat_message_metadata_passthrough: { turn_id: 't2' } } };
    const tokenCount = {
      timestamp: at(6),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 900, cached_input_tokens: 500, output_tokens: 80, reasoning_output_tokens: 20, total_tokens: 980 },
          last_token_usage: { input_tokens: 900, cached_input_tokens: 500, output_tokens: 80, reasoning_output_tokens: 20, total_tokens: 980 },
        },
      },
    };
    const base = [meta, turnCtx, userMsg, call, assistantMsg, output].map((o) => JSON.stringify(o));

    expect((await putFile('testbox-wsl', 'codex-sessions', relpath, base.join('\n'))).status).toBe(201);
    await drainQueue();
    const before = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?1').bind(SID).first<{ n: number }>();
    expect(before!.n).toBe(0);

    // Append ONLY the token_count event. Every block keeps its bytes; an earlier turn gains usage.
    expect((await putFile('testbox-wsl', 'codex-sessions', relpath, [...base, JSON.stringify(tokenCount)].join('\n'))).status).toBe(201);
    await drainQueue();

    const after = await testEnv.DB.prepare(
      'SELECT turn_index, input_tokens, output_tokens, cache_read_tokens, cache_basis FROM usage WHERE session_id = ?1',
    )
      .bind(SID)
      .all<{ turn_index: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_basis: string | null }>();
    expect(after.results.length).toBe(1);
    expect(after.results[0]!.input_tokens).toBe(900);
    expect(after.results[0]!.output_tokens).toBe(80);
    expect(after.results[0]!.cache_read_tokens).toBe(500);
    expect(after.results[0]!.cache_basis).toBe('subset');
  });

  it('still reports the rows it already paid for when a later batch throws', async () => {
    // The clear batch and any completed insert chunks are billed before a later chunk fails, and the
    // queue retries the whole write — so the failure path is exactly where attribution matters most.
    const FAILING = '66666666-5555-4444-8333-222222222222';
    const events = captureLogs();
    // Fail the block-insert chunk specifically: the clear batch has landed (and been billed) by then,
    // which is the exact shape of a partially-paid-for write.
    const indexDb = indexDbFor(testEnv, FAILING);
    const realBatch = indexDb.batch.bind(indexDb);
    const spy = vi.spyOn(indexDb, 'batch').mockImplementation((stmts: D1PreparedStatement[]) => {
      const sql = (stmts[0] as unknown as { statement?: string }).statement ?? '';
      if (sql.startsWith('INSERT INTO blocks ')) throw new Error('D1_ERROR: simulated mid-write failure');
      return realBatch(stmts);
    });
    try {
      const line = projectSessionLine(FAILING, '/home/tester/src/demo', 'content that fails mid-write');
      expect((await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${FAILING}.jsonl`, line)).status).toBe(201);
      await drainQueue();
    } finally {
      spy.mockRestore();
    }
    const cost = events.filter((e) => e.event === 'hub.d1.write_cost' && e.session === FAILING)[0];
    vi.restoreAllMocks();

    expect(cost).toBeTruthy();
    expect(cost!.outcome).toBe('failed');
    // The clear batch landed before the throw, so its cost is reported; the finalize never ran.
    expect(cost!.rows_written_finalize).toBe(0);
    expect(cost!.rows_written as number).toBe(cost!.rows_written_clear as number);
  });

describe('OMP ingest end-to-end', () => {
  const OMP_ID = '019f0000-0000-7000-8000-0000000000aa';
  const OMP_PATH = `-home-tester-src-demo/2026-07-19T10-00-00-000Z_${OMP_ID}.jsonl`;
  const OMP_CHILD_PATH = `-home-tester-src-demo/2026-07-19T10-00-00-000Z_${OMP_ID}/agent/child.jsonl`;
  const OMP_CONTENT = [
    { type: 'title', v: 1, title: 'OMP slot title', updatedAt: '2026-07-19T10:00:00.000Z', pad: '' },
    { type: 'session', version: 3, id: OMP_ID, timestamp: '2026-07-19T10:00:00.000Z', cwd: '/home/tester/src/omp', title: 'OMP header title' },
    { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-07-19T10:00:01.000Z', model: 'openai/gpt-test' },
    {
      type: 'message',
      id: 'u1',
      parentId: 'm1',
      timestamp: '2026-07-19T10:00:02.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'ompneedle user request' }], timestamp: 1_752_924_002_000 },
    },
    {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-07-19T10:00:03.000Z',
      message: {
        role: 'assistant',
        model: 'openai/gpt-test',
        content: [
          { type: 'thinking', thinking: 'private reasoning' },
          { type: 'text', text: 'I will inspect the OMP session.' },
          { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'notes.txt' } },
        ],
        usage: { input: 11, output: 22, cacheRead: 3, cacheWrite: 4 },
        stopReason: 'toolUse',
        timestamp: 1_752_924_003_000,
      },
    },
    {
      type: 'custom',
      id: 'tool-start-1',
      parentId: 'a1',
      customType: 'tool_execution_start',
    },
    {
      type: 'message',
      id: 'r1',
      parentId: 'tool-start-1',
      timestamp: '2026-07-19T10:00:04.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc1',
        toolName: 'read',
        content: [{ type: 'text', text: 'ompneedle tool output' }],
        isError: false,
        timestamp: 1_752_924_004_000,
      },
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'r1',
      timestamp: '2026-07-19T10:00:05.000Z',
      message: {
        role: 'assistant',
        model: 'openai/gpt-test',
        content: [{ type: 'text', text: 'The OMP session is indexed.' }],
        usage: { input: 12, output: 8 },
        stopReason: 'stop',
        timestamp: 1_752_924_005_000,
      },
    },
  ]
    .map((record) => JSON.stringify(record))
    .join('\n');

  beforeAll(async () => {
    const res = await putFile('omp-box', 'omp', OMP_PATH, OMP_CONTENT);
    expect(res.status).toBe(201);
    await drainQueue();
    const childContent = [
      { type: 'session', version: 3, id: 'child-header-id', timestamp: '2026-07-19T10:01:00.000Z', cwd: '/home/tester/src/omp' },
      {
        type: 'message',
        id: 'child-user',
        parentId: null,
        timestamp: '2026-07-19T10:01:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'child OMP task' }] },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n');
    const child = await putFile('omp-box', 'omp', OMP_CHILD_PATH, childContent);
    expect(child.status).toBe(201);
    await drainQueue();
  });

  it('indexes OMP metadata, usage, tool output, and searchable text', async () => {
    const row = await testEnv.DB.prepare(
      'SELECT harness, cwd, title, primary_model, index_state, tokens_in, tokens_out, tokens_cached FROM sessions WHERE session_id = ?1',
    )
      .bind(OMP_ID)
      .first<{ harness: string; cwd: string; title: string; primary_model: string; index_state: string; tokens_in: number; tokens_out: number; tokens_cached: number }>();
    expect(row).toMatchObject({
      harness: 'omp',
      cwd: '/home/tester/src/omp',
      title: 'OMP slot title',
      primary_model: 'openai/gpt-test',
      index_state: 'ready',
    });
    expect(Number(row?.tokens_in)).toBe(23);
    expect(Number(row?.tokens_out)).toBe(30);
    expect(Number(row?.tokens_cached)).toBe(3);
    const usageBasis = await testEnv.DB.prepare(
      'SELECT DISTINCT cache_basis FROM usage WHERE session_id = ?1',
    )
      .bind(OMP_ID)
      .all<{ cache_basis: string | null }>();
    expect(usageBasis.results).toEqual([{ cache_basis: 'disjoint' }]);

    const blocks = await indexDbFor(testEnv, OMP_ID).prepare(
      'SELECT btype, role, tool_name, text FROM blocks WHERE session_id = ?1 ORDER BY turn_index, block_index',
    )
      .bind(OMP_ID)
      .all<{ btype: string; role: string; tool_name: string | null; text: string | null }>();
    expect(blocks.results.map((block) => block.btype)).toEqual(['text', 'thinking', 'text', 'tool_use', 'tool_result', 'text']);
    const pathFlags = await indexDbFor(testEnv, OMP_ID).prepare(
      'SELECT DISTINCT on_main_path FROM blocks WHERE session_id = ?1',
    )
      .bind(OMP_ID)
      .all<{ on_main_path: number }>();
    expect(pathFlags.results.map((row) => row.on_main_path)).toEqual([1]);

    expect(blocks.results.find((block) => block.btype === 'tool_result')).toMatchObject({
      role: 'tool',
      text: 'ompneedle tool output',
    });
    const search = await SELF.fetch(`${API}/api/v1/search?q=ompneedle`, {
      headers: { 'x-dev-machine': 'omp-box' },
    });
    expect(search.status).toBe(200);
    const searchBody = (await search.json()) as {
      hits: Array<{ session_id: string; session: { title: string | null } }>;
    };
    const searchHit = searchBody.hits.find((hit) => hit.session_id === OMP_ID);
    expect(searchHit?.session.title).toBe('OMP slot title');

    const recent = await (await SELF.fetch(`${VIEWER}/?harness=omp`)).text();
    expect(recent).toContain(`<a href="/s/${OMP_ID}">OMP slot title</a>`);

    const detail = await (await SELF.fetch(`${VIEWER}/s/${OMP_ID}`)).text();
    expect(detail).toContain('<title>OMP slot title</title>');
    expect(detail).toContain('<h2 style="margin:0">OMP slot title</h2>');
  });

  it('renders OMP custom metadata ancestry in chronological and effective views', async () => {
    const chronological = await (await SELF.fetch(`${VIEWER}/s/${OMP_ID}?view=chronological`)).text();
    expect(chronological).toContain('ompneedle user request');
    expect(chronological).not.toContain('class="turn user rewound"');

    const effective = await (await SELF.fetch(`${VIEWER}/s/${OMP_ID}?view=effective`)).text();
    expect(effective).toContain('ompneedle user request');
    expect(effective).toContain('ompneedle tool output');
  });

  it('links nested OMP sidecars to their parent session', async () => {
    const childId = `omp:${OMP_ID}:agent/child.jsonl`;
    const row = await testEnv.DB.prepare(
      'SELECT harness, parent_session_id, is_sidechain, index_state FROM sessions WHERE session_id = ?1',
    )
      .bind(childId)
      .first<{ harness: string; parent_session_id: string; is_sidechain: number; index_state: string }>();
    expect(row).toMatchObject({
      harness: 'omp',
      parent_session_id: OMP_ID,
      is_sidechain: 1,
      index_state: 'ready',
    });
  });
});

describe('Antigravity CLI (agy) and Antigravity App end-to-end ingest', () => {
  const AGY_PARENT_ID = 'acddf9c5-82cd-4381-ba1a-cbab335cbe13';
  const AGY_CHILD_ID = '4297c3c4-5b32-4681-b021-c05c8457ea35';
  const APP_SESSION_ID = 'ec147dc8-c704-4ea1-8c53-e1a3c2162f1a';

  const AGY_PARENT_CONTENT = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-24T19:20:00Z',
      content: '<USER_REQUEST>\nexplore agyneedle opportunities\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T19:20:05Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 2500,
      output_tokens: 200,
      thinking: 'Planning agyneedle search.',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo agyneedle-cmd' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-24T19:20:06Z',
      content: 'Created At: 2026-11-24T11:20:06-08:00\nCompleted At: 2026-11-24T11:20:07-08:00\nagyneedle tool output',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T19:20:10Z',
      model: 'gemini-4-neon-high',
      input_tokens: 400,
      cache_read_tokens: 3500,
      output_tokens: 100,
      content: 'Here are the agyneedle findings.',
    },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n');

  const AGY_CHILD_CONTENT = [
    {
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-24T19:21:00Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T19:21:00Z sender=${AGY_PARENT_ID} priority=MESSAGE_PRIORITY_HIGH content=Analyze agyneedle PDFs\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T19:21:05Z',
      model: 'gemini-4-carbon-medium',
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 80,
      content: 'Child agyneedle report ready.',
    },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n');

  const APP_CONTENT = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-06-18T13:52:34Z',
      content: '<USER_REQUEST>\nremove appneedle glare from photo\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-06-18T13:52:35Z',
      thinking: 'Running image generation.',
      tool_calls: [{ name: 'generate_image', args: { Prompt: 'remove appneedle glare' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERATE_IMAGE',
      status: 'DONE',
      created_at: '2026-06-18T13:52:40Z',
      content: 'Created At: 2026-06-18T13:52:40Z\nCompleted At: 2026-06-18T13:52:52Z\nGenerated appneedle image.',
    },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n');

  beforeAll(async () => {
    expect(
      (
        await putFile(
          'amet-windows',
          'agy',
          `brain/${AGY_PARENT_ID}/.system_generated/logs/transcript_full.jsonl`,
          AGY_PARENT_CONTENT,
        )
      ).status,
    ).toBe(201);
    // Compact sibling should be stored and skipped without competing.
    expect(
      (
        await putFile(
          'amet-windows',
          'agy',
          `brain/${AGY_PARENT_ID}/.system_generated/logs/transcript.jsonl`,
          AGY_PARENT_CONTENT,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await putFile(
          'amet-windows',
          'agy',
          `brain/${AGY_CHILD_ID}/.system_generated/logs/transcript_full.jsonl`,
          AGY_CHILD_CONTENT,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await putFile(
          'amet-windows',
          'agy',
          `brain/${AGY_PARENT_ID}/.system_generated/subagents/${AGY_CHILD_ID}.json`,
          JSON.stringify({
            conversationId: AGY_CHILD_ID,
            workspaceUris: ['file:///C:/src/entrepreneurship'],
          }),
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await putFile(
          'amet-windows',
          'antigravity',
          `brain/${APP_SESSION_ID}/.system_generated/logs/transcript_full.jsonl`,
          APP_CONTENT,
        )
      ).status,
    ).toBe(201);
    await drainQueue();
  });

  it('indexes agy sessions with disjoint usage, derived USER_REQUEST title, FTS search, and viewer rendering', async () => {
    const row = await testEnv.DB.prepare(
      'SELECT harness, title, first_interaction_title, primary_model, index_state, tokens_in, tokens_out, tokens_cached FROM sessions WHERE session_id = ?1',
    )
      .bind(AGY_PARENT_ID)
      .first<{
        harness: string;
        title: string | null;
        first_interaction_title: string | null;
        primary_model: string | null;
        index_state: string;
        tokens_in: number;
        tokens_out: number;
        tokens_cached: number;
      }>();
    expect(row).toMatchObject({
      harness: 'agy',
      title: 'explore agyneedle opportunities',
      first_interaction_title: 'explore agyneedle opportunities',
      primary_model: 'gemini-4-neon-high',
      index_state: 'ready',
    });
    expect(Number(row?.tokens_in)).toBe(1400);
    expect(Number(row?.tokens_out)).toBe(300);
    expect(Number(row?.tokens_cached)).toBe(6000);

    const basis = await testEnv.DB.prepare('SELECT DISTINCT cache_basis FROM usage WHERE session_id = ?1')
      .bind(AGY_PARENT_ID)
      .all<{ cache_basis: string | null }>();
    expect(basis.results).toEqual([{ cache_basis: 'disjoint' }]);

    const compactFile = await testEnv.DB.prepare(
      "SELECT parse_state, session_id FROM files WHERE machine_id = 'amet-windows' AND store = 'agy' AND relpath = ?1",
    )
      .bind(`brain/${AGY_PARENT_ID}/.system_generated/logs/transcript.jsonl`)
      .first<{ parse_state: string; session_id: string | null }>();
    expect(compactFile).toEqual({ parse_state: 'skipped', session_id: null });

    const search = await SELF.fetch(`${API}/api/v1/search?q=agyneedle`, {
      headers: { 'x-dev-machine': 'amet-windows' },
    });
    expect(search.status).toBe(200);
    const searchBody = (await search.json()) as { hits: Array<{ session_id: string }> };
    expect(searchBody.hits.some((hit) => hit.session_id === AGY_PARENT_ID)).toBe(true);

    const listHtml = await (await SELF.fetch(`${VIEWER}/?harness=agy`)).text();
    expect(listHtml).toContain(`<a href="/s/${AGY_PARENT_ID}">explore agyneedle opportunities</a>`);

    const detailHtml = await (await SELF.fetch(`${VIEWER}/s/${AGY_PARENT_ID}`)).text();
    expect(detailHtml).toContain('Here are the agyneedle findings.');
    expect(detailHtml).toContain('agyneedle tool output');
    expect(detailHtml).toContain(`/s/${AGY_CHILD_ID}`);
  });

  it('links agy subagent sessions and hydrates workspace cwd/project from subagent-meta', async () => {
    const child = await testEnv.DB.prepare(
      'SELECT harness, parent_session_id, is_sidechain, cwd, project_name, index_state FROM sessions WHERE session_id = ?1',
    )
      .bind(AGY_CHILD_ID)
      .first<{
        harness: string;
        parent_session_id: string | null;
        is_sidechain: number;
        cwd: string | null;
        project_name: string | null;
        index_state: string;
      }>();
    expect(child).toMatchObject({
      harness: 'agy',
      parent_session_id: AGY_PARENT_ID,
      is_sidechain: 1,
      cwd: 'C:/src/entrepreneurship',
      project_name: 'entrepreneurship',
      index_state: 'ready',
    });
  });

  it('indexes and renders Antigravity App Windows sessions', async () => {
    const appRow = await testEnv.DB.prepare(
      'SELECT harness, first_interaction_title, index_state FROM sessions WHERE session_id = ?1',
    )
      .bind(APP_SESSION_ID)
      .first<{ harness: string; first_interaction_title: string | null; index_state: string }>();
    expect(appRow).toMatchObject({
      harness: 'antigravity',
      first_interaction_title: 'remove appneedle glare from photo',
      index_state: 'ready',
    });

    const listHtml = await (await SELF.fetch(`${VIEWER}/?harness=antigravity`)).text();
    expect(listHtml).toContain(`<a href="/s/${APP_SESSION_ID}">remove appneedle glare from photo</a>`);

    const detailHtml = await (await SELF.fetch(`${VIEWER}/s/${APP_SESSION_ID}`)).text();
    expect(detailHtml).toContain('Generated appneedle image.');
  });
});

describe('Antigravity CLI history.jsonl workspace → session cwd/project', () => {
  const MACHINE = 'agy-history-host';
  // Indexed before history.jsonl names its workspace: the history parse must fill it in.
  const EARLY_ID = '5f0c2a1e-7d4b-4c3e-9a8f-1b2c3d4e5f60';
  // Indexed after history.jsonl: the transcript parse must look the workspace up itself.
  const LATE_ID = '6a1d3b2f-8e5c-4d4f-8b9a-2c3d4e5f6071';
  const RELPATH = (id: string) => `brain/${id}/.system_generated/logs/transcript_full.jsonl`;
  const transcript = (prompts: string[]) =>
    prompts
      .map((prompt, i) =>
        JSON.stringify({
          step_index: i,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: `2026-12-10T04:${String(20 + i).padStart(2, '0')}:00Z`,
          content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
        }),
      )
      .join('\n');
  const HISTORY = [
    { display: '/model', workspace: 'C:\\src', type: 'slash_command' },
    { display: 'early histneedle prompt', workspace: 'C:\\src\\old-checkout', conversationId: EARLY_ID },
    { display: 'early histneedle follow-up', workspace: 'C:\\src\\harmonic-analyzer', conversationId: EARLY_ID.toUpperCase() },
    { display: 'late histneedle prompt', workspace: 'file:///C:/src/harmonic-analyzer', conversationId: LATE_ID },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');

  const sessionRow = (id: string) =>
    testEnv.DB.prepare('SELECT cwd, project_name, index_state FROM sessions WHERE session_id = ?1')
      .bind(id)
      .first<{ cwd: string | null; project_name: string | null; index_state: string }>();

  it('fills the workspace from history.jsonl whichever side is indexed first', async () => {
    expect((await putFile(MACHINE, 'agy', RELPATH(EARLY_ID), transcript(['early histneedle prompt']))).status).toBe(201);
    await drainQueue();
    expect(await sessionRow(EARLY_ID)).toMatchObject({ cwd: null, project_name: null, index_state: 'ready' });

    expect((await putFile(MACHINE, 'agy', 'history.jsonl', HISTORY)).status).toBe(201);
    await drainQueue();
    expect(await sessionRow(EARLY_ID)).toEqual({
      cwd: 'C:\\src\\harmonic-analyzer',
      project_name: 'harmonic-analyzer',
      index_state: 'ready',
    });

    expect((await putFile(MACHINE, 'agy', RELPATH(LATE_ID), transcript(['late histneedle prompt']))).status).toBe(201);
    await drainQueue();
    expect(await sessionRow(LATE_ID)).toEqual({
      cwd: 'C:/src/harmonic-analyzer',
      project_name: 'harmonic-analyzer',
      index_state: 'ready',
    });

    // A grown transcript re-parses with no cwd of its own; it must not wipe the history workspace.
    const grown = transcript(['early histneedle prompt', 'early histneedle follow-up']);
    expect((await putFile(MACHINE, 'agy', RELPATH(EARLY_ID), grown)).status).toBe(201);
    await drainQueue();
    expect(await sessionRow(EARLY_ID)).toMatchObject({ cwd: 'C:\\src\\harmonic-analyzer', project_name: 'harmonic-analyzer' });

    // The project facet reads the shard catalog replicas, so this proves the catalog synced too.
    const search = await SELF.fetch(`${API}/api/v1/search?q=histneedle&project=harmonic-analyzer`, {
      headers: { 'x-dev-machine': MACHINE },
    });
    expect(search.status).toBe(200);
    const hits = ((await search.json()) as { hits: Array<{ session_id: string }> }).hits;
    expect(new Set(hits.map((hit) => hit.session_id))).toEqual(new Set([EARLY_ID, LATE_ID]));
  });

  it('follows a workspace change and keeps workspaces a truncated history no longer lists', async () => {
    const truncated = JSON.stringify({ display: 'late histneedle moved', workspace: 'C:\\src\\dechatter', conversationId: LATE_ID });
    expect((await putFile(MACHINE, 'agy', 'history.jsonl', truncated)).status).toBe(201);
    await drainQueue();
    expect(await sessionRow(LATE_ID)).toMatchObject({ cwd: 'C:\\src\\dechatter', project_name: 'dechatter' });

    const grown = transcript(['early histneedle prompt', 'early histneedle follow-up', 'early histneedle third']);
    expect((await putFile(MACHINE, 'agy', RELPATH(EARLY_ID), grown)).status).toBe(201);
    await drainQueue();
    expect(await sessionRow(EARLY_ID)).toMatchObject({ cwd: 'C:\\src\\harmonic-analyzer', project_name: 'harmonic-analyzer' });

    const detail = await SELF.fetch(`${API}/api/v1/sessions/${EARLY_ID}`, { headers: { 'x-dev-machine': MACHINE } });
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { session: { cwd?: string } }).session.cwd).toBe('C:\\src\\harmonic-analyzer');
  });
});
});

/** The pricing reset on re-parse, exercised through the REAL ingest path.
 *
 * The equivalent test in pricing-pass.test.ts mimics writeSession's ON CONFLICT branch with a
 * hand-written UPDATE, so it asserts my model of that branch rather than the branch — it passes
 * even with the production reset deleted. This one puts the same file twice with different usage
 * and lets the consumer do it. */
describe('re-parse invalidates a stored cost', () => {
  const SID = '11111111-2222-4333-8444-555555555555';
  const BASIS_SID = '11111111-2222-4333-8444-555555555556';

  function transcript(inputTokens: number, sessionId = SID): string {
    return (
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        cwd: '/home/tester/src/demo',
        sessionId,
        version: '2.1.99',
        gitBranch: 'main',
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-07-20T10:00:00.000Z',
        message: { role: 'user', content: 'hi' },
      }) +
      '\n' +
      JSON.stringify({
        parentUuid: 'u1',
        isSidechain: false,
        cwd: '/home/tester/src/demo',
        sessionId,
        version: '2.1.99',
        gitBranch: 'main',
        type: 'assistant',
        uuid: 'a1',
        requestId: 'req_reparse',
        timestamp: '2026-07-20T10:00:01.000Z',
        message: {
          id: 'msg_reparse',
          role: 'assistant',
          model: 'reparse-model',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: inputTokens, output_tokens: 0, service_tier: 'standard' },
        },
      }) +
      '\n'
    );
  }

  async function seedReparsePrice(): Promise<void> {
    await testEnv.DB.prepare(
      `INSERT OR REPLACE INTO model_prices
         (model, effective_from, litellm_key, provider, input_cost, output_cost, cache_read_cost,
          cache_write_5m_cost, cache_write_1h_cost, source, fetched_at)
       VALUES ('reparse-model', '2026-01-01', 'reparse-model', 'anthropic', 1, 10, 0.1, 2, 4,
               'test', '2026-07-31T00:00:00Z')`,
    ).run();
  }

  async function seedUnrelatedDebt(sessionId: string, count = 1): Promise<void> {
    await testEnv.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO usage (session_id, turn_index, model, cache_basis, input_tokens)
       SELECT ?1, i, 'never-published-ingest-debt', 'disjoint', 1000000 FROM n`,
    ).bind(sessionId, count).run();
  }

  it('re-prices a turn whose tokens changed, through writeSession', async () => {
    await seedReparsePrice();

    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${SID}.jsonl`, transcript(1_000_000));
    await drainQueue();
    const first = await testEnv.DB.prepare('SELECT usd, priced_version FROM usage WHERE session_id = ?1')
      .bind(SID)
      .first<{ usd: number | null; priced_version: number }>();
    expect(first?.usd, 'the ingest pricing hook did not price the new session').toBeCloseTo(1, 6);
    expect(first?.priced_version, 'priced, but not stamped as priced -- the row stays due forever').toBe(PRICING_VERSION);

    // Same path, same file, five times the tokens. writeSession takes its ON CONFLICT branch.
    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${SID}.jsonl`, transcript(5_000_000));
    await drainQueue();

    // The count first, and it is not decoration. Everything below reads through `.first()`, which
    // with no ORDER BY picks an arbitrary row -- so if the conflict branch ever stopped matching
    // and INSERTED a second turn instead of updating the first, `.first()` could hand back the new
    // $5 row and every assertion here would pass while the thing under test was broken.
    const rows = await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?1')
      .bind(SID)
      .first<{ n: number }>();
    expect(rows?.n, 'the re-parse inserted a second usage row instead of updating the first').toBe(1);

    const after = await testEnv.DB.prepare(
      'SELECT usd, input_tokens, priced_version FROM usage WHERE session_id = ?1',
    )
      .bind(SID)
      .first<{ usd: number | null; input_tokens: number; priced_version: number }>();
    expect(after?.input_tokens, 'the re-parse did not reach the usage row').toBe(5_000_000);
    expect(after?.usd, 'the re-parsed turn kept the cost of its old token counts').toBeCloseTo(5, 6);
    // The reset is only half the mechanism; the row also has to come back UP to the current
    // version, or it stays due forever and every later pass re-prices it for nothing.
    expect(after?.priced_version, 'the re-priced row was not stamped with the current version').toBe(PRICING_VERSION);
  });

  it('re-writes a retained usage row when its stored cache basis is wrong', async () => {
    const relpath = `-home-tester-src-demo/${BASIS_SID}.jsonl`;
    await putFile('testbox-wsl', 'claude-projects', relpath, transcript(1_000_000, BASIS_SID));
    await drainQueue();

    const file = await testEnv.DB.prepare('SELECT id, r2_key FROM files WHERE session_id = ?1')
      .bind(BASIS_SID)
      .first<{ id: number; r2_key: string }>();
    expect(file).toBeTruthy();
    expect(
      (await testEnv.DB.prepare('SELECT cache_basis FROM usage WHERE session_id = ?1')
        .bind(BASIS_SID)
        .first<{ cache_basis: string | null }>())?.cache_basis,
    ).toBe('disjoint');

    // Simulate a row classified under the old provider-level rule. The transcript and all token
    // counters remain byte-identical, so cache_basis is the only field that can make sameUsage
    // send this retained turn through the corrective upsert.
    await testEnv.DB.prepare("UPDATE usage SET cache_basis = 'subset' WHERE session_id = ?1").bind(BASIS_SID).run();
    await deliverOne(file!.id, file!.r2_key);

    expect(
      (await testEnv.DB.prepare('SELECT cache_basis FROM usage WHERE session_id = ?1')
        .bind(BASIS_SID)
        .first<{ cache_basis: string | null }>())?.cache_basis,
    ).toBe('disjoint');
  });

  it.each(['empty', 'missing-file'] as const)('does not run global pricing for a %s parse batch', async (kind) => {
    const debt = `ingest-noop-pricing-${kind}`;
    await seedUnrelatedDebt(debt);
    try {
      if (kind === 'empty') {
        await consumeParseBatch({ messages: [] }, testEnv);
      } else {
        await deliverOne(-1, 'raw/testbox-wsl/claude-projects/no-such-file.jsonl');
      }
      const row = await testEnv.DB.prepare('SELECT usd, priced_at FROM usage WHERE session_id = ?1')
        .bind(debt).first<{ usd: number | null; priced_at: string | null }>();
      expect(row).toEqual({ usd: null, priced_at: null });
    } finally {
      await testEnv.DB.prepare('DELETE FROM usage WHERE session_id = ?1').bind(debt).run();
    }
  });

  it('does not price retained unchanged usage just because a delivery rewrites session metadata', async () => {
    const sid = '11111111-2222-4333-8444-555555555557';
    await seedReparsePrice();
    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${sid}.jsonl`, transcript(1_000_000, sid));
    await drainQueue();
    const file = await testEnv.DB.prepare('SELECT id, r2_key FROM files WHERE session_id = ?1')
      .bind(sid).first<{ id: number; r2_key: string }>();
    expect(file).toBeTruthy();
    // Leave recovery debt on an otherwise byte-identical turn. sameUsage must retain it; an
    // ingest delivery that changed no usage is not a reason to sweep that debt.
    await testEnv.DB.prepare('UPDATE usage SET usd = NULL, priced_at = NULL, priced_version = 0 WHERE session_id = ?1')
      .bind(sid).run();

    await deliverOne(file!.id, file!.r2_key);

    expect(
      await testEnv.DB.prepare('SELECT usd, priced_at, priced_version FROM usage WHERE session_id = ?1')
        .bind(sid).first(),
    ).toEqual({ usd: null, priced_at: null, priced_version: 0 });
    expect(
      (await testEnv.DB.prepare('SELECT index_state FROM sessions WHERE session_id = ?1').bind(sid)
        .first<{ index_state: string }>())?.index_state,
    ).toBe('ready');
  });

  it('prices multiple changed sessions in one batch ahead of unrelated recovery debt', async () => {
    const sessions = ['11111111-2222-4333-8444-555555555558', '11111111-2222-4333-8444-555555555559'];
    const debt = 'ingest-multiple-session-pricing-debt';
    await seedReparsePrice();
    await seedUnrelatedDebt(debt, 150); // More than the entire ingest pricing budget, and older ids.
    try {
      for (const sid of sessions) {
        expect(
          (await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${sid}.jsonl`, transcript(1_000_000, sid))).status,
        ).toBe(201);
      }
      const files = await testEnv.DB.prepare('SELECT id, r2_key FROM files WHERE session_id IN (SELECT value FROM json_each(?1))')
        .bind(JSON.stringify(sessions)).all<{ id: number; r2_key: string }>();
      expect(files.results).toHaveLength(2);
      const ack = vi.fn();
      const retry = vi.fn();
      await consumeParseBatch({
        messages: files.results.map((file) => ({
          id: String(file.id), timestamp: new Date(), attempts: 1,
          body: { file_id: file.id, r2_key: file.r2_key, reason: 'upload' as const },
          ack, retry,
        })),
      }, testEnv);

      expect(ack).toHaveBeenCalledTimes(2);
      expect(retry).not.toHaveBeenCalled();
      const priced = await testEnv.DB.prepare(
        'SELECT session_id, usd, priced_version FROM usage WHERE session_id IN (SELECT value FROM json_each(?1)) ORDER BY session_id',
      ).bind(JSON.stringify(sessions)).all();
      expect(priced.results).toEqual(sessions.map((session_id) => ({ session_id, usd: 1, priced_version: PRICING_VERSION })));
      expect(
        (await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?1 AND priced_at IS NOT NULL')
          .bind(debt).first<{ n: number }>())?.n,
      ).toBe(0);
    } finally {
      await testEnv.DB.prepare('DELETE FROM usage WHERE session_id = ?1').bind(debt).run();
    }
  });

  it('keeps successful parse acknowledgements when the scoped pricing write fails', async () => {
    const sid = '11111111-2222-4333-8444-55555555555a';
    await seedReparsePrice();
    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${sid}.jsonl`, transcript(1_000_000, sid));
    const file = await testEnv.DB.prepare('SELECT id, r2_key FROM files WHERE session_id = ?1')
      .bind(sid).first<{ id: number; r2_key: string }>();
    expect(file).toBeTruthy();
    await testEnv.DB.prepare(
      `CREATE TRIGGER fail_ingest_pricing BEFORE UPDATE OF usd ON usage
       WHEN NEW.session_id = '${sid}' BEGIN SELECT RAISE(FAIL, 'pricing_write_rejected'); END`,
    ).run();
    const ack = vi.fn();
    const retry = vi.fn();
    const logged = vi.spyOn(console, 'log');
    try {
      await consumeParseBatch({
        messages: [{
          id: String(file!.id), timestamp: new Date(), attempts: 1,
          body: { file_id: file!.id, r2_key: file!.r2_key, reason: 'upload' },
          ack, retry,
        }],
      }, testEnv);

      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(logged.mock.calls.some(([line]) => typeof line === 'string' &&
        line.includes('"event":"hub.pricing.batch_pass_failed"'))).toBe(true);
      expect(
        (await testEnv.DB.prepare('SELECT parse_state FROM files WHERE id = ?1').bind(file!.id)
          .first<{ parse_state: string }>())?.parse_state,
      ).toBe('parsed');
      expect(
        await testEnv.DB.prepare('SELECT usd, priced_at FROM usage WHERE session_id = ?1').bind(sid).first(),
      ).toEqual({ usd: null, priced_at: null });
    } finally {
      logged.mockRestore();
      await testEnv.DB.prepare('DROP TRIGGER fail_ingest_pricing').run();
    }
  });
});

/** The stored cost subtotal on `sessions`, exercised through the REAL ingest path, the same way
 * the pricing reset above is: what matters is the write path's finalize batch, not a hand-run
 * refresh statement. The shrinking case is the one a grouped `UPDATE ... FROM` refresh would get
 * wrong — a session whose usage rows are all gone has no aggregate row to join to and would keep
 * its previous subtotal forever — so it deliberately shrinks all the way to zero usage rows. */
describe('a re-parse keeps the stored session cost true to the surviving usage rows', () => {
  const SID = '22222222-3333-4444-8555-666666666666';

  function line(o: Record<string, unknown>): string {
    return JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      cwd: '/home/tester/src/demo',
      sessionId: SID,
      version: '2.1.99',
      gitBranch: 'main',
      ...o,
    });
  }

  /** One user turn followed by `assistantTurns` priced turns of a million input tokens each. */
  function transcript(assistantTurns: number): string {
    const lines = [line({ type: 'user', uuid: 'u1', timestamp: '2026-07-20T10:00:00.000Z', message: { role: 'user', content: 'hi' } })];
    for (let i = 0; i < assistantTurns; i++) {
      lines.push(
        line({
          parentUuid: i === 0 ? 'u1' : `a${i}`,
          type: 'assistant',
          uuid: `a${i + 1}`,
          requestId: `req_shrink_${i}`,
          timestamp: `2026-07-20T10:00:0${i + 1}.000Z`,
          message: {
            id: `msg_shrink_${i}`,
            role: 'assistant',
            model: 'shrink-model',
            content: [{ type: 'text', text: `ok ${i}` }],
            usage: { input_tokens: 1_000_000, output_tokens: 0, service_tier: 'standard' },
          },
        }),
      );
    }
    return lines.join('\n') + '\n';
  }

  async function storedCost(): Promise<{ cost_usd: number | null; cost_calls: number; cost_priced_calls: number; index_state: string }> {
    return (await testEnv.DB.prepare('SELECT cost_usd, cost_calls, cost_priced_calls, index_state FROM sessions WHERE session_id = ?1')
      .bind(SID)
      .first())! as never;
  }

  async function usageTruth(): Promise<{ usd: number | null; calls: number; priced: number }> {
    return (await testEnv.DB.prepare('SELECT SUM(usd) AS usd, COUNT(*) AS calls, COUNT(usd) AS priced FROM usage WHERE session_id = ?1')
      .bind(SID)
      .first())! as never;
  }

  it('follows the session from two priced turns down to none', async () => {
    await testEnv.DB.prepare(
      `INSERT OR REPLACE INTO model_prices
         (model, effective_from, litellm_key, provider, input_cost, output_cost, cache_read_cost,
          cache_write_5m_cost, cache_write_1h_cost, source, fetched_at)
       VALUES ('shrink-model', '2026-01-01', 'shrink-model', 'anthropic', 1, 10, 0.1, 2, 4,
               'test', '2026-07-31T00:00:00Z')`,
    ).run();

    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${SID}.jsonl`, transcript(2));
    await drainQueue();
    // The end-of-batch pricing hook is what fills `usd`, and it must refresh the subtotal after
    // doing so — otherwise a freshly indexed session reads as priced in `usage` and unpriced in
    // the list. Asserted as agreement with the rows, not as "$2": the hook is a latency optimisation
    // with a row budget, and this test is about the cache being TRUE, not about what was priced.
    const two = await storedCost();
    const twoTruth = await usageTruth();
    expect(twoTruth.calls).toBe(2);
    expect(twoTruth.priced, 'the ingest pricing hook did not price the new session').toBe(2);
    expect(two.index_state).toBe('ready');
    expect(two.cost_calls).toBe(2);
    expect(two.cost_priced_calls).toBe(2);
    expect(two.cost_usd).toBeCloseTo(twoTruth.usd!, 6);

    // Same file, one turn fewer. writeSession deletes the vanished row; the subtotal must be
    // recomputed from what survived, in the batch that upserts the session.
    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${SID}.jsonl`, transcript(1));
    await drainQueue();
    const one = await storedCost();
    const oneTruth = await usageTruth();
    expect(oneTruth.calls, 'the shrinking re-parse left the deleted usage row behind').toBe(1);
    expect(one.cost_calls, 'the stored call count kept the pre-shrink figure').toBe(1);
    expect(one.cost_priced_calls).toBe(oneTruth.priced);
    expect(one.cost_usd).toBeCloseTo(oneTruth.usd!, 6);

    // Down to no usage rows at all. This is the case that separates the correlated-subquery
    // refresh from a grouped join: there is no aggregate row for this session any more, so a join
    // would match nothing and leave the $1 subtotal standing on a session with nothing behind it.
    await putFile('testbox-wsl', 'claude-projects', `-home-tester-src-demo/${SID}.jsonl`, transcript(0));
    await drainQueue();
    const none = await storedCost();
    expect((await usageTruth()).calls).toBe(0);
    expect(none.index_state, 'the user-only transcript did not index as a session').toBe('ready');
    expect(none, 'a session with no usage rows kept the subtotal of the rows it used to have').toMatchObject({
      cost_usd: null,
      cost_calls: 0,
      cost_priced_calls: 0,
    });
  });
});

describe('flat parentless Claude Code cloud exports stay on the main path and reindex cleanly', () => {
  const SID = 'c100d000-0000-4000-8000-000000000001';
  const RELPATH = `cloud-export-fixture/${SID}.jsonl`;
  const R2_KEY = `raw/testbox-wsl/claude/${RELPATH}`;
  // Construct a linked root-rewind transcript whose lines have the EXACT same byte offsets and
  // lengths as the flat cloud export below. Ingesting it first populates D1 with genuine pre-fix
  // non-zero `row_hash` values (computed with on_main_path=0 for turns 0..2 and on_main_path=1 for
  // turn 3) and a NULL first_interaction_title — then swapping R2 to the flat cloud export and
  // running POST /api/v1/admin/reindex exercises the exact production retainablePrefix + row_hash
  // mismatch path without forcing row_hash = 0.
  const PRE_FIX_REWOUND_BODY = [
    JSON.stringify({ type: 'ai-title', title: 'Cloud export unlinked session' }),
    JSON.stringify({
      type: 'user',
      uuid: 'ce-u1',
      parentUuid: null,
      timestamp: '2026-11-01T05:41:09.000Z',
      message: { role: 'user', content: 'cloudexport first prompt' },
    }),
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      uuid: 'ce-sys1',
      cwd: '/home/user',
      timestamp: '2026-11-01T05:42:00.000Z',
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'ce-a1',
      parentUuid: 'ce-u1',
      timestamp: '2026-11-01T05:42:14.000Z',
      message: {
        role: 'assistant',
        model: 'claude-test-1',
        content: [{ type: 'text', text: 'cloudexport first answer' }],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'ce-u2',
      parentUuid: 'ce-a1',
      timestamp: '2026-11-01T05:43:00.000Z',
      message: { role: 'user', content: 'cloudexport second prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'ce-a2',
      parentUuid: null,
      timestamp: '2026-11-01T05:43:10.000Z',
      message: {
        role: 'assistant',
        model: 'claude-test-1',
        content: [{ type: 'text', text: 'cloudexport final answer' }],
      },
    }),
  ].join('\n');

  const BODY = [
    JSON.stringify({ type: 'ai-title', title: 'Cloud export unlinked session' }),
    JSON.stringify({
      type: 'user',
      uuid: 'ce-u1',
      _cloudPad0: null,
      timestamp: '2026-11-01T05:41:09.000Z',
      message: { role: 'user', content: 'cloudexport first prompt' },
    }),
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      uuid: 'ce-sys1',
      cwd: '/home/user',
      timestamp: '2026-11-01T05:42:00.000Z',
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'ce-a1',
      _cloudPad1: 'ce-u1',
      timestamp: '2026-11-01T05:42:14.000Z',
      message: {
        role: 'assistant',
        model: 'claude-test-1',
        content: [{ type: 'text', text: 'cloudexport first answer' }],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'ce-u2',
      _cloudPad2: 'ce-a1',
      timestamp: '2026-11-01T05:43:00.000Z',
      message: { role: 'user', content: 'cloudexport second prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'ce-a2',
      _cloudPad3: null,
      timestamp: '2026-11-01T05:43:10.000Z',
      message: {
        role: 'assistant',
        model: 'claude-test-1',
        content: [{ type: 'text', text: 'cloudexport final answer' }],
      },
    }),
  ].join('\n');

  it('persists on_main_path=1 for every turn, renders without rewound badges, and repairs genuine pre-fix rows on reindex', async () => {
    // 1. Seed genuine pre-fix state: turns 0..2 stored with on_main_path=0 and real non-zero row_hash.
    const up = await putFile('testbox-wsl', 'claude', RELPATH, PRE_FIX_REWOUND_BODY);
    expect(up.status).toBe(201);
    await drainQueue();

    const indexDb = indexDbFor(testEnv, SID);
    const beforeBlocks = await indexDb
      .prepare('SELECT turn_index, byte_start, byte_len, on_main_path, row_hash FROM blocks WHERE session_id = ?1 ORDER BY turn_index')
      .bind(SID)
      .all<{ turn_index: number; byte_start: number; byte_len: number; on_main_path: number; row_hash: number }>();
    expect(beforeBlocks.results.map((row) => row.on_main_path)).toEqual([0, 0, 0, 1]);
    expect(beforeBlocks.results.every((row) => row.row_hash !== 0)).toBe(true);

    const beforeSession = await testEnv.DB
      .prepare('SELECT first_interaction_title FROM sessions WHERE session_id = ?1')
      .bind(SID)
      .first<{ first_interaction_title: string | null }>();
    // Pre-fix, only the last turn is on_main_path=1, so first_interaction_title picks that turn instead of turn 0.
    expect(beforeSession?.first_interaction_title).toBe('cloudexport final answer');

    // 2. Replace R2 bytes with the byte-aligned flat cloud export (no parentUuid keys) and run admin reindex.
    await testEnv.RAW.put(R2_KEY, BODY);
    const reindexRes = await SELF.fetch(`${API}/api/v1/admin/reindex`, {
      method: 'POST',
      headers: { 'x-dev-machine': 'testbox-wsl', 'content-type': 'application/json' },
      body: JSON.stringify({ prefix: `raw/testbox-wsl/claude/cloud-export-fixture/` }),
    });
    expect(reindexRes.status).toBe(200);
    await drainQueue();

    const afterBlocks = await indexDb
      .prepare('SELECT turn_index, byte_start, byte_len, on_main_path, row_hash FROM blocks WHERE session_id = ?1 ORDER BY turn_index')
      .bind(SID)
      .all<{ turn_index: number; byte_start: number; byte_len: number; on_main_path: number; row_hash: number }>();
    expect(afterBlocks.results).toHaveLength(4);
    expect(afterBlocks.results.every((row) => row.on_main_path === 1)).toBe(true);
    // Byte positions stayed identical; only row_hash (via on_main_path) broke retainablePrefix.
    expect(afterBlocks.results.map((r) => [r.byte_start, r.byte_len])).toEqual(
      beforeBlocks.results.map((r) => [r.byte_start, r.byte_len]),
    );
    expect(afterBlocks.results.slice(0, 3).every((r, i) => r.row_hash !== beforeBlocks.results[i]!.row_hash)).toBe(true);

    const afterSession = await testEnv.DB
      .prepare('SELECT first_interaction_title FROM sessions WHERE session_id = ?1')
      .bind(SID)
      .first<{ first_interaction_title: string | null }>();
    expect(afterSession?.first_interaction_title).toBe('cloudexport first prompt');

    const chronological = await (await SELF.fetch(`${VIEWER}/s/${SID}?view=chronological`)).text();
    expect(chronological).toContain('cloudexport first prompt');
    expect(chronological).toContain('cloudexport final answer');
    expect(chronological).not.toMatch(/class="turn [^"]*rewound"/);

    const effective = await (await SELF.fetch(`${VIEWER}/s/${SID}?view=effective`)).text();
    expect(effective).toContain('cloudexport first prompt');
    expect(effective).toContain('cloudexport first answer');
    expect(effective).toContain('cloudexport second prompt');
    expect(effective).toContain('cloudexport final answer');
  });
});
