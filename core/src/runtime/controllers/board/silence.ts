import type { BoardController, ReadonlyBoard, Recommendation } from './types.js'

export class SilenceController implements BoardController {
  private readonly reported = new Map<string, string>()

  reconcile(board: ReadonlyBoard) {
    const messages: Recommendation[] = []
    for (const m of board.members) {
      if (m.id === 'main' || m.phase !== 'running') continue
      const condition = m.conditions.find((c) => c.type === 'Responsive')
      if (
        condition?.reason !== 'NoRecentActivity' ||
        this.reported.get(m.id) === condition.lastTransitionTime
      )
        continue
      this.reported.set(m.id, condition.lastTransitionTime)
      messages.push({
        receivers: ['main'],
        content:
          m.id +
          ' has had no observed backend activity for ten minutes. Check read_members and prior effects before intervening.',
      })
    }
    return messages
  }
}
