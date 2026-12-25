import { randomUUID } from 'node:crypto'
import { Fifo } from './fifo.js'
import type { Envelope } from './system.js'
import type { Message } from '../../board/message.js'
import type { MessageTrigger, Trigger } from '../../observation/events.js'

export interface Delivery {
  id: string
  text: string
  task?: string
  trigger: Trigger
  idleSignal?: AbortSignal
}

/** @spec One push source per member. Snapshot a routed Board post before waking the MemberController.
 * @case id=timestamp-tie,desc=multiple posts in one millisecond,expect=keep publication order
 * @link docs/member.md#source-与-queue
 */
export class MessageSource {
  readonly queue = new Fifo<Delivery>()

  constructor(private readonly queued: (id: string, trigger: Trigger) => void) {}

  receive(post: Message, trigger: MessageTrigger, note?: string) {
    this.enqueue({
      id: randomUUID(),
      text: note ? note + '\n' + JSON.stringify(post) : JSON.stringify(post),
      task: post.task,
      trigger,
    })
  }

  system({ message, source, delivery, idleSignal }: Envelope) {
    const { systemId, references = [] } = message
    this.enqueue({
      id: randomUUID(),
      text: JSON.stringify(message),
      idleSignal,
      task: message.task,
      trigger: {
        kind: 'system',
        systemId,
        source,
        postIds: references,
        reminder: delivery === 'reminder',
      },
    })
  }
  notice(text: string) {
    this.enqueue({
      id: randomUUID(),
      text,
      trigger: { kind: 'notice', postIds: [] },
    })
  }

  private enqueue(item: Delivery) {
    this.queue.push(item)
    this.queued(item.id, item.trigger)
  }
}
