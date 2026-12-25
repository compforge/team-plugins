import type { BoardController, ReadonlyBoard, Recommendation } from './types.js'

const windowMs = 5 * 60_000
const cooldown = 10 * 60_000
const threshold = 8

interface Exchange {
  task?: string
  pair: string[]
  turns: { sender: string; time: number; id: string }[]
  quietUntil: number
}

/** @spec Count alternating posts for one task and pair after routing. No controller can veto a recipient.
 * @case id=busy-steer,desc=two busy peers keep replying,expect=all inputs delivered and one advisory
 * @link docs/board.md#loopcontroller
 */
export class LoopController implements BoardController {
  private readonly exchanges = new Map<string, Exchange>()

  reconcile(board: ReadonlyBoard, now: number) {
    const alerts: Recommendation[] = []
    const removed = new Set(board.rosterChanges.flatMap((change) => change.removed))
    for (const [key, exchange] of this.exchanges) {
      if (exchange.pair.some((id) => removed.has(id))) {
        this.exchanges.delete(key)
        continue
      }
      exchange.turns = exchange.turns.filter((t) => now - t.time <= windowMs)
      if (!exchange.turns.length && exchange.quietUntil <= now) this.exchanges.delete(key)
    }
    for (const { message, subscribers } of board.messages.published) {
      const { sender, task, receivers, id } = message
      if (removed.has(sender) || sender.startsWith('system:')) continue
      if (sender === 'main') {
        // An explicit same-task message to both peers starts a new discussion.
        if (receivers.length >= 2) {
          for (const [key, exchange] of this.exchanges) {
            if (exchange.task === task && exchange.pair.every((peer) => receivers.includes(peer)))
              this.exchanges.delete(key)
          }
        }
        continue
      }
      for (const peer of subscribers) {
        if (removed.has(peer) || peer === 'main' || peer === sender) continue
        const pair = [sender, peer].sort()
        const key = JSON.stringify([task, ...pair])
        let exchange = this.exchanges.get(key)
        if (!exchange) {
          exchange = { task, pair, turns: [], quietUntil: 0 }
          this.exchanges.set(key, exchange)
        }
        const turns = exchange.turns
        if (turns.at(-1)?.sender === sender) turns.pop()
        turns.push({ sender, time: now, id })
        if (turns.length < threshold) continue
        const suppressed = now < exchange.quietUntil
        alerts.push({
          receivers: ['main'],
          task,
          references: turns.map((t) => t.id),
          content: `${pair.join(' and ')} exchanged ${threshold} alternating messages in ${windowMs / 60_000} minutes. Check the cited posts for disagreement. If needed, send both members a decision on this task.`,
          suppressed: suppressed ? 'cooldown' : undefined,
        })
        if (!suppressed) exchange.quietUntil = now + cooldown
        turns.length = 0
      }
    }
    return alerts
  }
}
