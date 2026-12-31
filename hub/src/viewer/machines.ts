import { esc, fmtBytes, page } from './layout';
import { machineLifecycle } from '../retired-machines';

interface MachineRow {
  machine_id: string;
  os: string | null;
  key_protection: string;
  collector_version: string | null;
  last_seen_at: string | null;
  last_upload_at: string | null;
  files_pending: number;
  files_error: number;
  files_total: number;
}

const STALE_MS = 72 * 60 * 60 * 1000;

/** GET /machines — fleet health table plus corpus totals. */
export async function machinesPage(env: Env): Promise<Response> {
  // Batch all three main-DB reads into one round trip. `sessions.block_count` is maintained by
  // ingest alongside blocks writes (avoiding 16 full-shard `COUNT(*) FROM blocks` scans over ~7.7M
  // rows), and `SUM(size)` reads the covering `idx_files_size` index instead of scanning full rows.
  const [machines, sessionTotals, rawTotal] = await env.DB.batch([
    env.DB.prepare(
      `SELECT m.machine_id, m.os, m.key_protection, m.collector_version, m.last_seen_at, m.last_upload_at,
              SUM(CASE WHEN f.parse_state IN ('pending', 'reserved') THEN 1 ELSE 0 END) AS files_pending,
              SUM(CASE WHEN f.parse_state = 'error' THEN 1 ELSE 0 END) AS files_error,
              COUNT(f.id) AS files_total
       FROM machines m LEFT JOIN files f ON f.machine_id = m.machine_id
       GROUP BY m.machine_id ORDER BY m.machine_id`,
    ),
    env.DB.prepare(
      `SELECT COUNT(*) AS sessions,
              COALESCE(SUM(CASE WHEN index_state != 'error' THEN block_count ELSE 0 END), 0) AS blocks
         FROM sessions`,
    ),
    env.DB.prepare(`SELECT COALESCE(SUM(size), 0) AS raw_bytes FROM files`),
  ]) as [
    D1Result<MachineRow>,
    D1Result<{ sessions: number; blocks: number }>,
    D1Result<{ raw_bytes: number }>,
  ];

  const totals = sessionTotals.results[0];
  const rawBytes = rawTotal.results[0]?.raw_bytes ?? 0;
  const blocks = totals?.blocks ?? 0;

  const now = Date.now();
  const rows = machines.results
    .map((m) => {
      const retired = machineLifecycle(m.machine_id, m.last_seen_at) === 'retired';
      const stale = !retired && isStale(m.last_seen_at, now);
      const cells = [
        `<td>${esc(m.machine_id)}</td>`,
        `<td>${esc(m.os ?? '—')}</td>`,
        `<td>${esc(m.key_protection)}</td>`,
        `<td>${esc(m.collector_version ?? '—')}</td>`,
        `<td>${esc(m.last_seen_at ?? 'never')}${stale ? ' <span class="badge" style="color:var(--err)">stale</span>' : ''}${retired ? ' <span class="badge">retired</span>' : ''}</td>`,
        `<td>${esc(m.last_upload_at ?? 'never')}</td>`,
        `<td>${m.files_pending || 0}</td>`,
        `<td>${m.files_error ? `<span style="color:var(--err)">${m.files_error}</span>` : 0}</td>`,
        `<td>${m.files_total || 0}</td>`,
      ].join('');
      return `<tr class="${stale ? 'stale' : ''}">${cells}</tr>`;
    })
    .join('');

  const body =
    `<h2>Machines</h2>` +
    `<p class="muted small">${esc(totals?.sessions ?? 0)} sessions · ${esc(blocks)} blocks · ${fmtBytes(rawBytes)} raw</p>` +
    `<table><thead><tr>` +
    ['Machine', 'OS', 'Key', 'Collector', 'Last seen', 'Last upload', 'Pending', 'Error', 'Files']
      .map((h) => `<th>${h}</th>`)
      .join('') +
    `</tr></thead><tbody>${rows || '<tr><td colspan="9" class="muted">No machines enrolled.</td></tr>'}</tbody></table>`;

  return page({ title: 'Machines — sessions', nav: 'machines', body });
}

function isStale(lastSeen: string | null, now: number): boolean {
  if (!lastSeen) return true;
  const t = Date.parse(lastSeen);
  return Number.isFinite(t) && now - t > STALE_MS;
}
