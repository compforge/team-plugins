import { randomUUID } from 'node:crypto'
import type { BoardMember } from '../../../board/index.js'
import type { Message } from '../../../board/message.js'
import type { Role } from '../../../loader/index.js'
import type { Observation } from '../../../observation/events.js'
import type { Envelope } from '../system.js'
import {
  activity,
  block,
  busy,
  clearProbes,
  condition,
  silent,
  idle,
  initialStatus,
  type Member,
  type MemberMetadata,
  type MemberBinding,
  type MemberStatus,
} from '../../member.js'
import {
  ExecutionUnconfirmed,
  type Client,
  type MemberObserver,
  type ClientFactory,
} from '../../client.js'
import { MemberProbes } from './probe.js'
import { MessageSource } from '../source.js'
import type { Host } from '../../index.js'

export interface ControllerContext {
  host: Host
  playbook: string
  createClient: ClientFactory
  review?: boolean
  signal: AbortSignal
  record(event: Observation, time?: string): void
  save(): void
  membership(
    member: MemberController,
    action: 'join' | 'deliver',
    time: string,
    detail?: { deliveryId: string; method: 'run' | 'steer'; postId?: string },
  ): void
  notice(text: string): void
  changed(): void
}

// A Member Controller advances one member's work in FIFO order. The host drives Main's turns.
export class MemberController {
  readonly member: Member
  private reviewedAt?: string
  private reminder?: Envelope
  private reminderDeliveredAt?: number
  readonly source: MessageSource
  private readonly state: MemberStatus
  private client?: Client
  private probes?: MemberProbes
  private readonly abort = new AbortController()
  private draining = false
  private task?: string
  private latestProgress?: string
  private latestMessage?: string
  private lastResult?: string
  private failure?: string
  private lastSample = 0
  private priorWork = false

  constructor(
    metadata: MemberMetadata,
    role: Role,
    private readonly ctx: ControllerContext,
    joinedAt?: string,
    time = joinedAt ?? new Date().toISOString(),
  ) {
    this.state = initialStatus(time, joinedAt)
    this.source = new MessageSource((deliveryId, trigger) => {
      this.syncQueue()
      this.ctx.save()
      this.ctx.record({ type: 'member.queued', role: this.id, deliveryId, trigger })
      if (this.faulted) {
        this.ctx.notice(
          this.id +
            ' is blocked. Delivery ' +
            deliveryId +
            ' remains pending. Check read_members before assigning more work.',
        )
      } else if (!this.draining) {
        this.draining = true
        queueMicrotask(() => void this.drain())
      }
    })
    const controller = this
    this.member = Object.freeze({
      signal: AbortSignal.any([ctx.signal, this.abort.signal]),
      metadata,
      spec: Object.freeze({ role }),
      get status() {
        return structuredClone(controller.state)
      },
    })
  }

  get id() {
    return this.member.metadata.id
  }
  get role() {
    return this.member.spec.role
  }
  get joined() {
    return !!this.state.joinedAt
  }
  get faulted() {
    return !!this.state.fault
  }
  get busy() {
    return this.state.phase === 'running' || this.state.phase === 'queued'
  }
  get activeTask() {
    return this.task
  }
  async close() {
    this.abort.abort()
    this.source.queue.takeAll()
    this.probes?.cancelAll()
    this.expireReminder()
    try {
      await this.client?.close()
      return true
    } catch (error) {
      this.ctx.host.log(
        'client close failed',
        this.id + ' ' + (error instanceof Error ? error.name : 'unknown'),
      )
      return false
    }
  }
  snapshot(): BoardMember {
    const { fault, ...status } = this.member.status
    return { ...this.member.metadata, role: this.role.id, ...status }
  }
  diagnostics() {
    return {
      ...this.member.metadata,
      role: this.role.id,
      ...this.member.status,
      config: { ...this.role.config },
      lastResult: this.lastResult,
      failure: this.failure,
    }
  }
  restore(previous: BoardMember, now: string) {
    const { joinedAt, lastDeliveryAt, lastActivityAt, lastProgressAt, lastReminderAt } = previous
    this.priorWork = !!lastDeliveryAt
    Object.assign(this.state, {
      joinedAt,
      lastDeliveryAt,
      lastActivityAt,
      lastProgressAt,
      lastReminderAt,
    })
    if (this.ctx.review) this.reviewedAt = now
  }
  remember(post: Pick<Message, 'kind' | 'id'>) {
    if (post.kind === 'progress') this.latestProgress = post.id
    else this.latestMessage = post.id
  }
  onBoard(event: Extract<Observation, { type: `board.${string}` }>, time: string) {
    if (event.type === 'board.read' && this.ctx.review && event.via !== 'read') this.reviewedAt = time
    if (event.type !== 'board.published') return
    this.remember({ id: event.postId, kind: event.kind })
    if (event.kind === 'progress') {
      this.state.lastProgressAt = time
      this.ctx.changed()
      this.expireReminder()
    }
  }
  newSessionPrompt(input: string) {
    if (!this.priorWork) return input
    return [
      'Fresh session for ' +
        this.id +
        '. Use read_goals and check prior effects before acting on current work.',
      ...[this.latestProgress, this.latestMessage]
        .filter(Boolean)
        .map((message) => 'read_messages(' + JSON.stringify({ ids: [message] }) + ')'),
      input,
    ].join('\n')
  }
  private registerProbes() {
    if (!this.probes && this.client?.probes?.length)
      this.probes = new MemberProbes(this.client.probes, (kind) =>
        this.ctx.host.log('invalid probe', this.id + ' ' + kind),
      )
  }
  bind(binding?: MemberBinding) {
    this.probes?.cancelAll()
    clearProbes(this.state)
    if (binding) {
      Object.assign(this.state, binding)
      this.registerProbes()
      this.reconcileProbes(Date.now())
    } else {
      this.probes = undefined
      delete this.state.harness
      delete this.state.harnessType
      delete this.state.backend
      delete this.state.model
    }
    this.ctx.changed()
  }
  join(time: string) {
    if (this.joined) return false
    this.state.joinedAt = time
    this.ctx.membership(this, 'join', time)
    return true
  }
  get reviewDue() {
    const { lastReminderAt } = this.state
    return !!lastReminderAt && (!this.reviewedAt || this.reviewedAt < lastReminderAt)
  }
  observation() {
    return {
      ...this.snapshot(),
      probes: this.probes?.snapshot() ?? [],
      reviewedAt: this.reviewedAt,
      reminderPending: !!this.reminder,
      reminderDeliveredAt: this.reminderDeliveredAt,
    }
  }
  system(envelope: Envelope) {
    if (envelope.delivery === 'reminder') {
      const time = new Date().toISOString()
      this.state.lastReminderAt = time
      this.ctx.save()
      this.ctx.record({ type: 'member.reminder', role: this.id }, time)
      if (!this.ctx.review) {
        this.reminder = envelope
        return
      }
    }
    this.source.system(envelope)
  }
  private expireReminder() {
    if (!this.reminder) return
    const { source, message } = this.reminder
    this.reminder = undefined
    this.ctx.record({
      type: 'system_message.expired',
      role: this.id,
      source,
      systemId: message.systemId,
    })
  }
  takeReminder() {
    if (!this.state.busySince || this.faulted || !this.reminder) return
    const { source, message } = this.reminder
    this.reminder = undefined
    this.reminderDeliveredAt = Date.now()
    this.ctx.record({
      type: 'system_message.delivered',
      role: this.id,
      source,
      systemId: message.systemId,
    })
    return JSON.stringify(message)
  }
  markSilent(now: number) {
    if (
      this.stopped ||
      this.state.phase !== 'running' ||
      this.state.conditions.some((c) => c.type === 'Silent')
    )
      return
    const time = new Date(now).toISOString()
    silent(this.state, time)
    this.ctx.record({ type: 'member.silent', role: this.id }, time)
    this.ctx.save()
    this.ctx.changed()
    this.reconcileProbes(now)
  }

  /** @spec Only check health during silence. A result never counts as backend activity.
   * @case id=unrelated-kind,desc=the same client also offers other checks,expect=only health runs
   * @link docs/member.md#probe
   */
  reconcileProbes(now: number) {
    if (this.stopped || !this.probes) return
    const { phase, conditions } = this.state
    if (phase === 'running' && conditions.some((c) => c.type === 'Silent' && c.status === 'True')) {
      const last = conditions.find((c) => c.type === 'Healthy')?.lastProbeTime
      if (!last || now - Date.parse(last) >= 60_000) this.probe('health', 'Healthy', 5_000)
    }
  }

  private probe(kind: string, type: string, timeoutMs: number) {
    void this.probes?.run(kind, timeoutMs, (result) => {
      if (this.stopped) return
      const time = new Date().toISOString()
      const prior = this.state.conditions.find((c) => c.type === type)
      const changed = prior?.status !== result.status || prior.reason !== result.reason
      const value = condition(this.state, type, result.status, result.reason, time)
      value.lastProbeTime = time
      if (result.message) value.message = result.message
      else delete value.message
      if (changed) {
        this.ctx.record({ type: 'member.probed', role: this.id, kind, condition: { ...value } }, time)
        this.ctx.host.log('probe', [this.id, kind, type, value.status, value.reason].join(' '))
      }
      this.ctx.save()
      this.ctx.changed()
    })
  }

  private syncQueue() {
    this.state.pending = this.source.queue.length
    if (!this.state.busySince && !this.faulted) this.state.phase = this.state.pending ? 'queued' : 'idle'
    this.ctx.changed()
  }

  private get stopped() {
    return this.member.signal.aborted || this.faulted
  }

  private readonly observer: MemberObserver = {
    onBusy: (input) => {
      if (this.stopped) return
      this.priorWork ||= !!this.state.busySince
      this.task = input.task
      this.failure = this.lastResult = undefined
      if (this.state.busySince) return
      const time = new Date().toISOString()
      busy(this.state, time)
      this.ctx.record({ type: 'member.busy', role: this.id }, time)
      this.ctx.save()
      this.ctx.changed()
    },
    onActivity: (kind, name) => {
      if (this.stopped || !this.state.busySince) return
      const now = Date.now()
      const time = new Date(now).toISOString()
      const previous = this.state.activity
      const same = previous?.kind === kind && previous.name === name
      const value = same ? previous : { kind, name, startedAt: time }
      this.probes?.cancel('health')
      activity(this.state, value, time)
      // Keep reads live without writing every model delta to SQLite and the journal.
      if (same && now - this.lastSample < 5000) return
      this.lastSample = now
      this.ctx.record({ type: 'member.activity', role: this.id, activity: value }, time)
      this.ctx.changed()
      this.ctx.save()
    },
    onSteer: (input) => {
      if (this.stopped) return () => {}
      return (outcome) => {
        if (this.stopped) return
        this.ctx.record({ type: 'member.steered', role: this.id, deliveryId: input.deliveryId, outcome })
        if (outcome === 'unknown')
          this.ctx.notice(
            'Delivery ' +
              input.deliveryId +
              ' (post ' +
              input.postId +
              ') to ' +
              this.id +
              ' is uncertain. It will not be replayed. Check the Board and prior effects.',
          )
      }
    },
    onResult: (result) => {
      if (this.stopped) return
      this.lastResult = result
      this.ctx.record({ type: 'member.completed', role: this.id, detail: result })
    },
    onError: (error) => {
      if (this.stopped) return
      this.failure = String(error)
      if (error instanceof ExecutionUnconfirmed) {
        const time = new Date().toISOString()
        const faultId = randomUUID()
        const { reason } = error
        this.state.fault = { id: faultId, reason, detectedAt: time }
        this.expireReminder()
        this.probes?.cancelAll()
        block(this.state, reason, time)
        this.ctx.record({ type: 'member.faulted', role: this.id, faultId, reason }, time)
      }
      this.ctx.record({ type: 'member.failed', role: this.id, detail: this.failure })
      this.ctx.host.log('failed', this.id + ' ' + this.failure)
      this.ctx.notice(this.id + ' failed: ' + this.failure + '. Inspect read_members before continuing.')
      this.ctx.save()
      this.ctx.changed()
    },
    onIdle: () => {
      if (this.stopped || !this.state.busySince) return
      this.priorWork = true
      this.task = undefined
      this.expireReminder()
      const time = new Date().toISOString()
      this.probes?.cancel('health')
      idle(this.state, time)
      this.ctx.record({ type: 'member.idle', role: this.id }, time)
      this.ctx.save()
      this.ctx.changed()
    },
  }

  /** @spec Submit in arrival order. Only admission gates the next delivery.
   * @case id=busy,desc=another task arrives while a tool runs,expect=the plugin receives it before the tool finishes
   * @link docs/member.md#reconcile
   */
  private async drain() {
    const { playbook } = this.ctx
    const { signal } = this.member
    const queue = this.source.queue
    while (!this.stopped && queue.length) {
      const { id: deliveryId, trigger, task, text: input } = queue.head!
      const postId = 'postId' in trigger ? trigger.postId : undefined
      const method = trigger.kind === 'direct' && task && task === this.task ? 'steer' : 'run'
      const role = this.id
      try {
        if (!this.client) {
          this.client = this.ctx.createClient(this.member, this.observer)
          this.registerProbes()
        }
        await this.client[method]({
          playbook,
          deliveryId,
          postId,
          task,
          input,
          heartbeat: trigger.kind === 'system' && trigger.reminder,
          signal,
        })
      } catch (error) {
        if (signal.aborted) return
        queue.shift()
        this.syncQueue()
        this.ctx.record({
          type: 'member.delivery_failed',
          role,
          deliveryId,
          method,
          detail: String(error),
        })
        this.observer.onError(error)
        continue
      }
      if (signal.aborted) return
      queue.shift()
      this.syncQueue()
      const time = new Date().toISOString()
      this.state.lastDeliveryAt = time
      this.join(time)
      this.ctx.record({ type: 'member.delivered', role, deliveryId, method }, time)
      if (trigger.kind === 'system')
        this.ctx.record(
          {
            type: 'system_message.delivered',
            source: trigger.source,
            systemId: trigger.systemId,
            role,
            deliveryId,
          },
          time,
        )
      this.ctx.membership(this, 'deliver', time, { deliveryId, method, postId })
      this.ctx.host.log('delivered', role + ' ' + method + ' delivery=' + deliveryId)
    }
    this.draining = false
  }
}
