import { working, type BoardController, type ReadonlyBoard, type Recommendation } from './types.js'

const interval = 10 * 60_000
function at(value?: string) {
  return value ? Date.parse(value) : 0
}

/** @spec Only a report or an explicit review defers a reminder. Activity and transport keepalives alone do not.
 * @case id=active-without-report,desc=a busy member keeps reading,expect=one pending progress reminder
 * @link docs/board.md#heartbeat
 */
export class HeartbeatController implements BoardController {
  reconcile(board: ReadonlyBoard, now: number) {
    const messages: Recommendation[] = []
    for (const m of board.members) {
      if (m.id === 'main' || m.phase !== 'running' || !m.busySince || m.reminderPending) continue
      const baseline = Math.max(
        at(m.busySince),
        at(m.progress?.reportedAt),
        at(m.lastReminderAt),
        m.reminderDeliveredAt ?? 0,
      )
      if (now - baseline >= interval)
        messages.push({
          receivers: [m.id],
          delivery: 'reminder',
          content:
            'Playbook heartbeat: check your assignment. Use post_message with kind progress. Include where when relevant and describe your work, progress and blockers in content. Ask the member who can resolve a blocker, or ask main for help.',
        })
    }
    return messages
  }
}

export class LeaderHeartbeatController implements BoardController {
  reconcile(board: ReadonlyBoard, now: number): Recommendation[] {
    if (!working(board)) return []
    const main = board.members.find((m) => m.id === 'main')
    if (!main?.joinedAt || main.phase === 'faulted') return []
    const baseline = Math.max(at(main.joinedAt), at(main.reviewedAt), at(main.lastReminderAt))
    if (now - baseline < interval) return []
    return [
      {
        receivers: ['main'],
        delivery: 'reminder',
        content:
          'Playbook heartbeat: review open goals, members and their progress. Check questions and missing updates. Act only where needed.',
      },
    ]
  }
}
