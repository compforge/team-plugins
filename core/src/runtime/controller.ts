import { randomUUID } from 'node:crypto'
import type { BoardMember, Board } from '../board/index.js'
import type { MessageInput, Message } from '../board/message.js'
import type { Role } from '../loader/index.js'
import type { Observation, FaultReason } from '../observation/events.js'
import { Heartbeat, progressReminder, reviewReminder } from './heartbeat.js'
import { ancestry, type Trace } from './loop-guard.js'
import { memberActivity, type Member, type MemberMetadata, type MemberStatus } from './member.js'
import { ExecutionUnconfirmed, type Client, type RunResult, type ClientFactory } from './client.js'
import { MessageSource, type Delivery } from './source.js'
import type { Host } from './index.js'

interface Execution {
  batchId: string
  tasks: Set<string>
  client?: Client
  steering?: Promise<void>
  receivedAt?: string
  progressAt?: string
}

export interface ControllerContext {
  host: Host
  playbook: string
  createClient: ClientFactory
  review?: boolean
  signal: AbortSignal
  record(event: Observation, time?: string): void
  save(): void
  membership(member: Controller, action: 'join' | 'wake', time: string): void
  notice(text: string): void
  changed(): void
}

/** One serial inbox per identity. The host drives Main's turns. */
export class Controller {
  readonly member: Member
  private readonly clock = new Heartbeat()
  readonly source: MessageSource
  private client?: Client
  private current?: Execution
  private scheduled = false
  private fault?: MemberStatus['fault']
  private lastWakeAt?: string
  private latestProgress?: string
  private latestMessage?: string
  private lastResult?: string
  private failure?: string
  private joinedAt?: string
  private chain?: Trace

  constructor(
    metadata: MemberMetadata,
    role: Role,
    private readonly ctx: ControllerContext,
    joinedAt?: string,
  ) {
    this.source = new MessageSource((queueId, trigger) => {
      this.ctx.save()
      this.ctx.record({ type: 'member.queued', role: this.id, queueId, trigger })
      this.schedule()
    })
    this.joinedAt = joinedAt
    this.clock.lastActiveAt = joinedAt
    const controller = this
    this.member = Object.freeze({
      metadata,
      spec: Object.freeze({ role }),
      get status() {
        return controller.status()
      },
    })
  }

  get id() {
    return this.member.metadata.id
  }
  get role() {
    return this.member.spec.role
  }
  get trace() {
    return this.chain
  }
  get batchId() {
    return this.current?.batchId
  }
  get joined() {
    return !!this.joinedAt
  }
  async close() {
    try {
      await this.client?.close()
    } catch (error) {
      this.ctx.host.log(
        'client close failed',
        this.id + ' ' + (error instanceof Error ? error.name : 'unknown'),
      )
    }
  }
  get faulted() {
    return !!this.fault
  }
  get busy() {
    return !!this.current || (!this.fault && this.pending.length > 0)
  }
  get activeTask() {
    const tasks = this.current?.tasks
    return tasks?.size === 1 ? tasks.values().next().value : undefined
  }
  private status(): MemberStatus {
    return {
      ...memberActivity(this.pending.length, !!this.fault, this.current),
      fault: this.fault && { ...this.fault },
      joinedAt: this.joinedAt,
      lastWakeAt: this.lastWakeAt,
      ...this.clock.times(),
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
    this.joinedAt = previous.joinedAt
    this.lastWakeAt = previous.lastWakeAt
    this.clock.lastActiveAt = this.ctx.review ? now : previous.lastActiveAt
    this.clock.lastProgressAt = previous.lastProgressAt
    this.clock.lastHeartbeatAt = previous.lastHeartbeatAt
    if (this.ctx.review) this.clock.reviewedAt = now
  }
  remember(post: Pick<Message, 'kind' | 'id'>) {
    if (post.kind === 'progress') this.latestProgress = post.id
    else this.latestMessage = post.id
  }
  onBoard(event: Extract<Observation, { type: `board.${string}` }>, time: string) {
    if (event.type === 'board.read') {
      if (this.ctx.review && event.via !== 'read') this.clock.reviewedAt = time
      return
    }
    this.clock.lastActiveAt = time
    if (event.type !== 'board.published') return
    this.remember({ id: event.postId, kind: event.kind })
    if (event.kind === 'progress') {
      this.clock.lastProgressAt = time
      this.clock.pending = false
      if (this.current) this.current.progressAt = time
    } else if (event.input?.task) this.current?.tasks.add(event.input.task)
  }
  newSessionPrompt(input: string) {
    const id = this.id
    if (!this.lastWakeAt) return input
    const { latestProgress, latestMessage } = this
    return [
      'Fresh session for ' +
        id +
        '. Use read_goals and check prior effects before acting on current work.',
      ...[latestProgress, latestMessage]
        .filter(Boolean)
        .map((message) => 'read_messages(' + JSON.stringify({ ids: [message] }) + ')'),
      input,
    ].join('\n')
  }

  /** @spec Binding or receipt establishes join time. Only receipt advances lastWakeAt.
   * @case id=rebind,desc=replace a session,expect=preserve original join time
   * @link docs/architecture.md#board-contract
   */
  join(time: string) {
    if (this.joinedAt) return false
    this.joinedAt = time
    this.ctx.membership(this, 'join', time)
    return true
  }

  received(batchId?: string) {
    const active = this.current
    if (
      !active ||
      this.fault ||
      active.receivedAt ||
      (batchId !== undefined && batchId !== active.batchId)
    )
      return
    const time = new Date().toISOString()
    active.receivedAt = time
    this.join(time)
    this.lastWakeAt = this.clock.lastActiveAt = time
    this.ctx.membership(this, 'wake', time)
    this.ctx.record({ type: 'member.received', role: this.id, batchId: active.batchId }, time)
  }

  report(board: Board, batchId: string | undefined, input?: MessageInput) {
    if (!batchId || this.fault || this.current?.batchId !== batchId || !this.current.receivedAt)
      throw new Error('Progress requires the current received batch')
    const post = input ? board.publish(this.id, input, this.activeTask) : undefined
    const time = post?.createdAt ?? new Date().toISOString()
    this.current.progressAt = this.clock.lastActiveAt = time
    if (!post) this.ctx.save()
    this.ctx.record({ type: 'member.progress', role: this.id, batchId }, time)
    return post
  }

  private block(reason: FaultReason, batchId: string) {
    const faultId = randomUUID()
    this.fault = { id: faultId, reason, batchId }
    this.ctx.record({ type: 'member.faulted', role: this.id, faultId, reason, batchId })
  }

  get reviewDue() {
    const { lastHeartbeatAt, reviewedAt } = this.clock
    return !!lastHeartbeatAt && (!reviewedAt || lastHeartbeatAt > reviewedAt)
  }
  takeReminder() {
    if (!this.current || this.fault || !this.clock.pending) return
    this.clock.pending = false
    this.clock.deliveredAt = Date.now()
    return progressReminder
  }

  heartbeat(now: number) {
    const main = !!this.ctx.review
    const since = main ? this.joinedAt : this.current?.receivedAt
    if (!since || this.fault || !this.clock.due(since, now, main)) return
    const time = new Date(now).toISOString()
    this.clock.lastHeartbeatAt = time
    this.ctx.save()
    this.ctx.record({ type: 'member.heartbeat', role: this.id, batchId: this.batchId }, time)
    if (main) this.source.notice(reviewReminder, 'heartbeat')
    else this.clock.pending = true
  }

  private get pending() {
    return this.source.queue
  }

  private async consume(active: Execution) {
    while (active.client && !this.ctx.signal.aborted) {
      const item = this.pending.find((entry) => !entry.followup)
      if (!item) return
      const { task } = item
      if (
        item.trigger.kind === 'direct' &&
        task &&
        active.tasks.has(task) &&
        active.receivedAt &&
        active.client.steer &&
        !this.pending.some(
          (earlier) => earlier.followup && earlier.trigger.kind === 'direct' && earlier.task === task,
        )
      ) {
        if (await this.steer(active, item)) continue
      }
      item.followup = true
    }
  }

  /** @spec Only an explicit refusal permits a follow-up for a submitted steer.
   * @case id=late-steer,desc=run settles during admission,expect=wait for the decision before starting another batch
   * @link docs/architecture.md#dispatch
   */
  private async steer(active: Execution, item: Delivery) {
    if (item.trigger.kind !== 'direct' || !active.client?.steer || this.ctx.signal.aborted) return false
    // A member may publish a reply before the backend reports acceptance.
    // Include this delivery in the loop trace while its outcome is pending.
    const previousTrace = this.chain
    this.chain = ancestry([{ trace: previousTrace }, item])
    let outcome: 'accepted' | 'unknown' = 'accepted'
    try {
      const accepted = await active.client.steer(item.text)
      if (accepted === false) {
        this.chain = previousTrace
        return false
      }
      if (accepted !== true) outcome = 'unknown'
    } catch {
      outcome = 'unknown'
    }
    if (this.ctx.signal.aborted) return false
    this.pending.splice(this.pending.indexOf(item), 1)
    this.ctx.record({
      type: 'member.steered',
      role: this.id,
      batchId: active.batchId,
      queueId: item.id,
      outcome,
    })
    this.ctx.save()
    this.ctx.host.log(
      'steer ' + outcome,
      this.id + ' batch=' + active.batchId + ' post=' + item.trigger.postId,
    )
    if (outcome === 'unknown')
      this.ctx.notice(
        `Delivery of post ${item.trigger.postId} to ${this.id} is uncertain. It will not be replayed. Check the Board and prior effects.`,
      )
    return true
  }

  private schedule() {
    if (!this.scheduled && !this.fault && this.pending.length) {
      this.scheduled = true
      queueMicrotask(() => {
        this.scheduled = false
        void this.reconcile()
      })
    }
    this.ctx.changed()
  }

  /** @spec Consume each batch once. Only a confirmed stop permits the next batch to run.
   * @case id=unconfirmed,desc=disconnect after receipt,expect=block only this member without replay
   * @case id=busy,desc=unrelated work arrives during a turn,expect=the same client receives it in the next batch
   * @link docs/architecture.md#dispatch
   */
  private async reconcile() {
    if (this.ctx.signal.aborted || this.fault || !this.pending.length) return
    if (this.current) {
      const active = this.current
      if (!active.client || active.steering) return
      active.steering = this.consume(active)
      try {
        await active.steering
      } finally {
        active.steering = undefined
        if (active.client && this.pending.some((item) => !item.followup)) this.schedule()
      }
      return
    }
    const { member } = this
    const batch = this.pending.splice(0)
    const batchId = randomUUID()
    const active: Execution = {
      batchId,
      tasks: new Set(batch.flatMap((item) => (item.task ? [item.task] : []))),
    }
    this.current = active
    const { id } = member.metadata
    // Only the messages that triggered this turn contribute to its wakeup path.
    this.chain = ancestry(batch)
    const input = batch.map((item) => item.text).join('\n')
    this.failure = undefined
    this.lastResult = undefined
    try {
      this.ctx.save()
      this.ctx.record({
        type: 'member.dispatched',
        role: id,
        batchId,
        queueIds: batch.map((item) => item.id),
      })
      this.ctx.host.log('dispatch', id + ' batch=' + batchId)
      this.client ??= this.ctx.createClient(member)
      // Only a live batch accepts steering. Drain its last offer before reusing the client.
      active.client = this.client
      let result: RunResult
      try {
        result = await active.client.run({
          playbook: this.ctx.playbook,
          heartbeat: batch.every((item) => item.trigger.kind === 'heartbeat'),
          batchId,
          input,
          signal: this.ctx.signal,
        })
      } finally {
        active.client = undefined
        await active.steering
      }
      if (!this.ctx.signal.aborted) {
        if (typeof result !== 'string') {
          this.received(batchId)
          this.ctx.record({ type: 'member.delivered', role: id, batchId })
          return
        }
        this.lastResult = result
        this.clock.lastActiveAt = new Date().toISOString()
        this.ctx.record(
          { type: 'member.completed', role: id, batchId, detail: result },
          this.clock.lastActiveAt,
        )
      }
    } catch (error) {
      if (this.ctx.signal.aborted) return
      if (error instanceof ExecutionUnconfirmed) this.block(error.reason, batchId)
      this.failure = String(error)
      this.clock.lastActiveAt = new Date().toISOString()
      this.ctx.record(
        { type: 'member.failed', role: id, batchId, detail: this.failure },
        this.clock.lastActiveAt,
      )
      this.ctx.host.log('failed', id + ' ' + this.failure)
      this.ctx.notice(`${id} failed: ${this.failure}. Inspect read_members before continuing.`)
    } finally {
      this.chain = undefined
      this.clock.pending = false
      this.current = undefined
      if (!this.ctx.signal.aborted) {
        this.ctx.save()
        this.ctx.host.log('settled', id)
        this.schedule()
      }
    }
  }
}
