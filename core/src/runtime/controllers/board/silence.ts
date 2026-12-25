import type { BoardController, BoardEffect, ReadonlyBoard } from './types.js'

const minute = 60_000

/** @spec Silence invites a check, never a takeover. Only escalate once per uninterrupted gap.
 * @case id=quiet-healthy,desc=the thread still responds,expect=defer the advisory until thirty minutes
 * @link docs/board.md#silencecontroller
 */
export class SilenceController implements BoardController {
  private readonly reported = new Set<string>()

  reconcile(board: ReadonlyBoard, now: number) {
    const effects: BoardEffect[] = []
    for (const change of board.rosterChanges) for (const id of change.removed) this.reported.delete(id)
    for (const m of board.members) {
      if (m.id === 'main') continue
      const silent = m.conditions.some((c) => c.type === 'Silent' && c.status === 'True')
      if (!silent) this.reported.delete(m.id)
      if (!m.busySince || m.phase !== 'running' || this.reported.has(m.id)) continue
      const since = Math.max(Date.parse(m.busySince), Date.parse(m.lastActivityAt ?? m.busySince))
      if (now - since < 10 * minute) continue
      if (!silent) {
        effects.push({ member: m.id, condition: 'Silent' })
        continue
      }

      const health = m.conditions.find((c) => c.type === 'Healthy')
      const probe = m.probes.find((p) => p.kind === 'health')
      if (probe && (!health || probe.pending)) continue
      if (health?.status === 'True' && now - since < 30 * minute) continue
      this.reported.add(m.id)
      const evidence = health
        ? `Healthy=${health.status} (${health.reason}) at ${health.lastProbeTime}.`
        : 'No health probe is available.'
      effects.push({
        receivers: ['main'],
        content:
          `No backend activity observed for ${m.id} for ${Math.floor((now - since) / minute)} minutes. ${evidence} ` +
          'The member may still be working or the host may have been asleep. Check read_members and prior effects. ' +
          'Do not take over or reassign work based on inactivity alone.',
      })
    }
    return effects
  }
}
