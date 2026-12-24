import { randomUUID } from 'node:crypto'
import type { Message } from '../board/message.js'
import type { MessageTrigger, Trigger } from '../observation/events.js'
import type { Trace } from './loop-guard.js'

export interface Delivery {
  id: string
  text: string
  task?: string
  trigger: Trigger
  trace?: Trace
}

/** @spec One push source per member. Snapshot a routed Board post before waking the Controller.
 * @case id=timestamp-tie,desc=multiple posts in one millisecond,expect=keep publication order
 * @link docs/member.md#source-与-queue
 */
export class MessageSource {
  readonly queue: Delivery[] = []

  constructor(private readonly queued: (id: string, trigger: Trigger) => void) {}

  receive(post: Message, trigger: MessageTrigger, trace: Trace, note?: string) {
    this.enqueue({
      id: randomUUID(),
      text: note ? note + '\n' + JSON.stringify(post) : JSON.stringify(post),
      task: post.task,
      trigger,
      trace,
    })
  }

  notice(text: string, kind: 'notice' | 'heartbeat' = 'notice') {
    this.enqueue({
      id: randomUUID(),
      text,
      trigger: { kind, postIds: [] },
    })
  }

  private enqueue(item: Delivery) {
    this.queue.push(item)
    this.queued(item.id, item.trigger)
  }
}
