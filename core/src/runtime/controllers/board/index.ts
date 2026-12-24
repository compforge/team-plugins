import { randomUUID } from 'node:crypto'
import { Fifo } from '../fifo.js'
import type { Envelope } from '../system.js'
import type { Observation } from '../../../observation/events.js'
import { HeartbeatController, LeaderHeartbeatController } from './heartbeat.js'
import { IdleController } from './idle.js'
import { LoopController } from './loop.js'
import { SilenceController } from './silence.js'
import type {
  BoardChange,
  BoardController,
  ControllerRegistration,
  Publication,
  ReadonlyBoard,
} from './types.js'

export const builtins: ControllerRegistration[] = [
  { name: 'heartbeat', triggers: ['tick'], create: () => new HeartbeatController() },
  { name: 'leader-heartbeat', triggers: ['tick'], create: () => new LeaderHeartbeatController() },
  { name: 'silence', triggers: ['tick', 'member.changed'], create: () => new SilenceController() },
  { name: 'idle', triggers: ['member.changed'], create: () => new IdleController() },
  { name: 'loop', triggers: ['message.published'], create: () => new LoopController() },
]

/** @spec One synchronous pass per dirty controller. Publications are deltas in Board order, never restored history.
 * @case id=throwing-rule,desc=one controller throws,expect=other controllers and normal deliveries continue
 * @link docs/board.md#board-controller
 */
export class BoardControllers {
  private readonly instances = new Map<ControllerRegistration, BoardController>()
  private readonly pending = new Fifo<{ change: BoardChange; post?: Publication }>()
  private alerted = false
  private scheduled = false
  private closed = false

  constructor(
    registrations: Iterable<ControllerRegistration>,
    private readonly view: (published: readonly Publication[]) => ReadonlyBoard,
    private readonly markSilent: (id: string, now: number) => void,
    private readonly deliver: (envelope: Envelope, receiver: string) => void,
    private readonly record: (event: Observation) => void,
    private readonly log: (event: string, detail: string) => void,
  ) {
    for (const registration of registrations) {
      try {
        this.instances.set(registration, registration.create())
      } catch (error) {
        this.failed(registration.name, error)
      }
    }
  }
  private failed(source: string, error: unknown) {
    const reason = error instanceof Error ? error.name : 'unknown'
    this.record({ type: 'controller.failed', source, reason })
    this.log('controller failed', source + ' ' + reason)
  }
  notified() {
    this.alerted = true
    this.schedule()
  }
  change(change: BoardChange, post?: Publication) {
    if (this.closed) return
    this.pending.push({ change, post })
    this.schedule()
  }
  private schedule() {
    if (this.closed || this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      this.flush()
    })
  }
  tick() {
    if (this.closed) return
    this.pending.push({ change: 'tick' })
    this.flush()
  }
  private flush() {
    if (this.closed) return
    const notified = this.alerted
    this.alerted = false
    if (!this.pending.length) return
    const changes = new Set<BoardChange>()
    const published: Publication[] = []
    for (const { change, post } of this.pending.takeAll()) {
      changes.add(change)
      if (post) published.push(Object.freeze(post))
    }
    Object.freeze(published)
    // Finish all reads before any resulting system delivery changes the member queues.
    const silent = new Set<string>()
    const outputs: Envelope[] = []
    const now = Date.now()
    for (const [{ name, triggers }, controller] of this.instances) {
      if (triggers && !triggers.some((t) => changes.has(t))) continue
      try {
        for (const draft of controller.reconcile(this.view(published), now)) {
          if ('condition' in draft) {
            if (name !== 'silence' || draft.condition !== 'Silent')
              throw new Error('Invalid condition owner')
            silent.add(draft.member)
            continue
          }
          const { suppressed, unlessNotified, receivers, references, content, task, delivery } = draft
          const reason = suppressed ?? (unlessNotified && notified ? 'already-notified' : undefined)
          const meta = { source: name, postIds: references, receivers }
          if (reason) {
            this.record({ type: 'controller.suppressed', ...meta, reason })
            continue
          }
          const systemId = randomUUID()
          this.record({ type: 'controller.triggered', ...meta, systemId })
          outputs.push({
            source: name,
            delivery,
            message: {
              kind: 'message',
              sender: `system:${name}`,
              systemId,
              receivers,
              references,
              content,
              task,
            },
          })
        }
      } catch (error) {
        this.failed(name, error)
      }
    }
    for (const id of silent) this.markSilent(id, now)
    for (const envelope of outputs) {
      for (const receiver of new Set(envelope.message.receivers)) {
        try {
          this.deliver(envelope, receiver)
        } catch (error) {
          this.failed(envelope.source, error)
        }
      }
    }
  }
  close() {
    this.closed = true
    this.instances.clear()
    this.pending.takeAll()
  }
}
