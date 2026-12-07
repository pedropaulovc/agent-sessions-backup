import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { indexDbs, indexShardFor } from '../src/index-shards';
import { childCostSumsCte, sessionModelCostsStatement } from '../src/session-cost';

const testEnv = env as unknown as Env;
const VIEWER = 'http://sessions.local';
const API = 'http://api.sessions.local';

function explainDetails(rows: Array<{ detail?: string }>): string {
  return rows.map((r) => r.detail ?? '').join('\n');
}

/** Wrap a D1 binding so tests can count calls without sharing the WeakMap verification cache. */
function spyD1WithRawStatements(
  target: D1Database,
  onCall: (op: string, sql: string) => void,
): D1Database {
  const rawOf = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();
  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(t, prop) {
        if (prop === 'bind') {
          return (...args: unknown[]) => wrapStmt(t.bind(...args), sql);
        }
        if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw') {
          return (...args: unknown[]) => {
            onCall(String(prop), sql);
            return (t[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(t, prop, t);
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
    rawOf.set(proxy, { stmt, sql });
    return proxy;
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'prepare') {
        return (sql: string) => wrapStmt(t.prepare(sql), sql);
      }
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          const unwrapped = stmts.map((s) => rawOf.get(s)?.stmt ?? s);
          const sqls = stmts.map((s) => rawOf.get(s)?.sql ?? '<raw>');
          onCall('batch', sqls.join('\n---\n'));
          return t.batch(unwrapped);
        };
      }
      const value = Reflect.get(t, prop, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
}

function makeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
    passThroughOnException() {},
    props: {},
  } as ExecutionContext;
  return {
    ctx,
    flush: async () => { await Promise.all(pending); },
  };
}

describe('performance and query-plan regressions', () => {
  beforeAll(async () => {
    await testEnv.DB.prepare(
      `INSERT OR IGNORE INTO machines (machine_id, os) VALUES ('perf-box', 'linux')`,
    ).run();
    await testEnv.DB.prepare(
      `INSERT OR IGNORE INTO sessions (session_id, harness, machine_id, os, primary_model, project_name, started_at, ended_at, index_state, cost_usd, cost_calls, cost_priced_calls)
       VALUES ('perf-session-1', 'omp', 'perf-box', 'linux', 'claude-opus', 'demo', '2026-12-01T10:00:00.000Z', '2026-12-01T10:15:00.000Z', 'ready', 1.25, 2, 2)`,
    ).run();
  });

  it('sessionModelCosts seeks usage_session instead of scanning usage_model', async () => {
    // Extract SQL by passing a lightweight prepare spy so we EXPLAIN the exact production statement.
    let capturedSql = '';
    const captureDb = {
      prepare(sql: string) {
        capturedSql = sql;
        return { bind: () => ({}) };
      },
    } as unknown as D1Database;
    sessionModelCostsStatement(captureDb, 'perf-session-1');

    const plan = await testEnv.DB.prepare(`EXPLAIN QUERY PLAN ${capturedSql}`)
      .bind('perf-session-1')
      .all<{ detail: string }>();
    const details = explainDetails(plan.results);
    expect(details).toContain('SEARCH u USING INDEX usage_session (session_id=?)');
    expect(details).not.toContain('usage_model');
    expect(details).not.toContain('SCAN u');
  });

  it('consumer canonical-selection and supersede queries use files_session_state instead of files_state', async () => {
    const bestParsedPlan = await testEnv.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT id FROM (
         SELECT f.id AS id, m.priority AS priority, f.size AS size, f.mtime AS mtime
         FROM files f JOIN machines m ON m.machine_id = f.machine_id
         WHERE f.session_id = ?1 AND f.parse_state = 'parsed' AND f.id != ?2
         UNION ALL
         SELECT f2.id AS id, m2.priority AS priority, f2.size AS size, f2.mtime AS mtime
         FROM files f2 JOIN machines m2 ON m2.machine_id = f2.machine_id
         WHERE f2.id = ?2
       )
       ORDER BY priority ASC, size DESC, mtime DESC, id ASC LIMIT 1`,
    ).bind('perf-session-1', 1).all<{ detail: string }>();
    const bestDetails = explainDetails(bestParsedPlan.results);
    expect(bestDetails).toContain('SEARCH f USING INDEX files_session_state (session_id=? AND parse_state=?)');
    expect(bestDetails).not.toContain('files_state');

    const supersedePlan = await testEnv.DB.prepare(
      `EXPLAIN QUERY PLAN
       UPDATE files SET parse_state = 'superseded'
       WHERE session_id = ?1 AND id != ?2 AND parse_state = 'parsed'`,
    ).bind('perf-session-1', 1).all<{ detail: string }>();
    const supersedeDetails = explainDetails(supersedePlan.results);
    expect(supersedeDetails).toContain('SEARCH files USING INDEX files_session_state (session_id=? AND parse_state=?)');
    expect(supersedeDetails).not.toContain('files_state');
  });

  it('default recent sessions query uses sessions_primary_recent with no temp B-tree sort', async () => {
    const plan = await testEnv.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT sessions.session_id AS session_id, harness, started_at
       FROM sessions
       WHERE sessions.parent_session_id IS NULL AND sessions.is_sidechain = 0
       ORDER BY COALESCE(started_at, '') DESC, session_id DESC LIMIT 101`,
    ).all<{ detail: string }>();
    const details = explainDetails(plan.results);
    expect(details).toContain('SEARCH sessions USING INDEX sessions_primary_recent (parent_session_id=? AND is_sidechain=?)');
    expect(details).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });

  it('machines raw-bytes total and childCostSumsCte use covering indexes', async () => {
    const sizePlan = await testEnv.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT COALESCE(SUM(size), 0) AS raw_bytes FROM files`,
    ).all<{ detail: string }>();
    expect(explainDetails(sizePlan.results)).toContain('SCAN files USING COVERING INDEX idx_files_size');

    for (const db of [testEnv.DB, ...indexDbs(testEnv)]) {
      const costPlan = await db.prepare(
        `EXPLAIN QUERY PLAN WITH RECURSIVE ${childCostSumsCte()} SELECT * FROM child_cost_sums`,
      ).all<{ detail: string }>();
      expect(explainDetails(costPlan.results)).toContain('COVERING INDEX sessions_parent_cost');
    }
  });

  it('cold-start non-shard routes touch zero shards and heartbeat skips catalog outbox polling', async () => {
    const shardCalls: Array<{ shard: number; op: string; sql: string }> = [];
    const mainCalls: Array<{ op: string; sql: string }> = [];
    const coldEnv: Env = {
      ...testEnv,
      DB: spyD1WithRawStatements(testEnv.DB, (op, sql) => mainCalls.push({ op, sql })),
      IDX00: spyD1WithRawStatements(indexDbs(testEnv)[0]!, (op, sql) => shardCalls.push({ shard: 0, op, sql })),
      IDX01: spyD1WithRawStatements(indexDbs(testEnv)[1]!, (op, sql) => shardCalls.push({ shard: 1, op, sql })),
    };

    for (const path of ['/', '/stats', '/machines', '/skills']) {
      const { ctx, flush } = makeCtx();
      const res = await worker.fetch(new Request(`${VIEWER}${path}`), coldEnv, ctx);
      await flush();
      expect(res.status, path).toBe(200);
    }
    expect(shardCalls).toEqual([]);

    mainCalls.length = 0;
    const { ctx, flush } = makeCtx();
    const hb = await worker.fetch(
      new Request(`${API}/api/v1/heartbeat`, {
        method: 'POST',
        headers: { 'x-dev-machine': 'perf-box', 'content-type': 'application/json' },
        body: JSON.stringify({ collector_version: '1.0.0', stores: {} }),
      }),
      coldEnv,
      ctx,
    );
    await flush();
    expect(hb.status).toBe(200);
    expect(shardCalls).toEqual([]);
    expect(mainCalls.some((c) => c.sql.includes('session_catalog_outbox'))).toBe(false);
  });

  it('cold-start /s/:id touches only its owning shard in one read-only batch and main DB in one batch', async () => {
    const sessionId = 'perf-session-1';
    const ownerShard = indexShardFor(testEnv, sessionId);
    const otherShard = 1 - ownerShard;

    const shardCalls: Array<{ shard: number; op: string; sql: string }> = [];
    const mainCalls: Array<{ op: string; sql: string }> = [];
    const coldEnv: Env = {
      ...testEnv,
      DB: spyD1WithRawStatements(testEnv.DB, (op, sql) => mainCalls.push({ op, sql })),
      IDX00: spyD1WithRawStatements(indexDbs(testEnv)[0]!, (op, sql) => shardCalls.push({ shard: 0, op, sql })),
      IDX01: spyD1WithRawStatements(indexDbs(testEnv)[1]!, (op, sql) => shardCalls.push({ shard: 1, op, sql })),
    };

    const { ctx, flush } = makeCtx();
    const res = await worker.fetch(new Request(`${VIEWER}/s/${sessionId}`), coldEnv, ctx);
    expect(res.status).toBe(200);
    await res.text();
    await flush();

    // Never touches sibling shards!
    expect(shardCalls.filter((c) => c.shard === otherShard)).toEqual([]);
    // Only ONE batch on the owning shard, with read-only shard_meta verification (zero INSERT writes)!
    const ownerCalls = shardCalls.filter((c) => c.shard === ownerShard);
    expect(ownerCalls).toHaveLength(1);
    expect(ownerCalls[0]!.op).toBe('batch');
    expect(ownerCalls[0]!.sql).toContain('shard_meta');
    expect(ownerCalls[0]!.sql).not.toContain('INSERT INTO shard_meta');
    // Only ONE batch on main DB!
    expect(mainCalls).toHaveLength(1);
    expect(mainCalls[0]!.op).toBe('batch');

    // Second (warm) request on the same coldEnv skips shard_meta entirely.
    shardCalls.length = 0;
    const { ctx: ctx2, flush: flush2 } = makeCtx();
    const res2 = await worker.fetch(new Request(`${VIEWER}/s/${sessionId}`), coldEnv, ctx2);
    expect(res2.status).toBe(200);
    await res2.text();
    await flush2();
    expect(shardCalls).toHaveLength(1);
    expect(shardCalls[0]!.sql).not.toContain('shard_meta');
  });

  it('concurrent shard layout verifications do not share in-flight promises across requests', async () => {
    // If request A fails or hangs while verifying a shard, request B must run its own verification
    // instead of awaiting request A's promise (which throws cross-request promise resolution Error 1101).
    let calls = 0;
    const realShard0 = indexDbs(testEnv)[0]!;
    const flakyShard0 = new Proxy(realShard0, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes('shard_meta')) return stmt;
            return new Proxy(stmt, {
              get(s, sprop) {
                if (sprop === 'first') {
                  return async (...args: unknown[]) => {
                    const attempt = ++calls;
                    if (attempt === 1) {
                      await new Promise((resolve) => setTimeout(resolve, 20));
                      throw new Error('simulated aborted request A');
                    }
                    return (s.first as (...a: unknown[]) => unknown)(...args);
                  };
                }
                const v = Reflect.get(s, sprop, s);
                return typeof v === 'function' ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const concurrentEnv: Env = { ...testEnv, IDX00: flakyShard0 };
    const { assertShardLayoutFor } = await import('../src/index-shards');
    // Find a session id that hashes to shard 0.
    let s0 = 'shard0-probe-0';
    for (let i = 0; i < 100; i++) {
      if (indexShardFor(testEnv, `shard0-probe-${i}`) === 0) {
        s0 = `shard0-probe-${i}`;
        break;
      }
    }
    const [first, second] = await Promise.allSettled([
      assertShardLayoutFor(concurrentEnv, s0),
      assertShardLayoutFor(concurrentEnv, s0),
    ]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(calls).toBe(2);
  });
});
