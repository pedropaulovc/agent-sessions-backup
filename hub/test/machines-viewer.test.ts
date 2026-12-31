import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { machinesPage } from '../src/viewer/machines';

const testEnv = env as unknown as Env;
const IDS = ['vm-solidworks-windows', 'machines-viewer-silent'];

async function rowFor(machineId: string): Promise<string> {
  const html = await (await machinesPage(testEnv)).text();
  const row = html.match(/<tr class="[^"]*">.*?<\/tr>/gs)?.find((r) => r.includes(`<td>${machineId}</td>`));
  return row ?? '';
}

describe('/machines', () => {
  afterEach(async () => {
    await testEnv.DB.batch(IDS.map((id) => testEnv.DB.prepare('DELETE FROM machines WHERE machine_id = ?1').bind(id)));
  });

  it('marks a retired machine as retired and any other silent one as stale', async () => {
    await testEnv.DB.batch(
      IDS.map((id) =>
        testEnv.DB.prepare(`INSERT INTO machines (machine_id, os, last_seen_at) VALUES (?1, 'windows', '2026-09-16T14:37:46.993Z')`).bind(id)),
    );
    const retired = await rowFor('vm-solidworks-windows');
    expect(retired).toContain('>retired</span>');
    expect(retired).not.toContain('stale');
    const silent = await rowFor('machines-viewer-silent');
    expect(silent).toContain('>stale</span>');
    expect(silent).not.toContain('retired');
  });
});
