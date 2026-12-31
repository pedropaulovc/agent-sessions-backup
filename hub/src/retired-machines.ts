/** Machines that are gone for good, with the time each was retired.
 *
 * Their rows stay in D1 because the sessions they backed up belong to them. The watchdog stops
 * reporting them, so no alert waits for a heartbeat that can't come, and /machines shows them as
 * retired instead of stale. A machine heard from after its retirement counts as active again.
 */
const RETIRED_AT: Readonly<Record<string, string>> = {
  'vm-solidworks-windows': '2026-12-31T00:00:00.000Z',
};

export type MachineLifecycle = 'active' | 'retired';

export function machineLifecycle(machineId: string, lastSeenAt: string | null): MachineLifecycle {
  const retiredAt = RETIRED_AT[machineId];
  if (retiredAt === undefined) return 'active';
  if (lastSeenAt !== null && Date.parse(lastSeenAt) >= Date.parse(retiredAt)) return 'active';
  return 'retired';
}
