import { working, type BoardController, type ReadonlyBoard, type Recommendation } from './types.js'

export class IdleController implements BoardController {
  private active = false

  reconcile(board: ReadonlyBoard): Recommendation[] {
    const wasActive = this.active
    this.active = working(board)
    if (this.active || !wasActive) return []
    const blocked = board.members.some((m) => m.phase === 'faulted')
    const content = blocked
      ? 'No runnable work remains. Check read_members for blocked members and verify prior effects.'
      : 'All members are idle. Check read_members and the available evidence against the goal. Continue, ask for a decision, report a blocker or deliver.'
    const goals = board.goals.length
    return [
      {
        receivers: ['main'],
        content: goals ? content + ' Open goals: ' + goals + '.' : content,
        unlessNotified: true,
      },
    ]
  }
}
