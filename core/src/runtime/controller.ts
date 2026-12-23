import { randomUUID } from 'node:crypto'
import type { BoardMember, Board } from '../board/index.js'
import type { MessageInput, Message } from '../board/message.js'
import type { Role } from '../loader/index.js'
import type { Observation, Trigger, FaultReason } from '../observation/events.js'
import { Heartbeat, progressReminder, reviewReminder } from './heartbeat.js'
import { ancestry, type Trace } from './loop-guard.js'
import { memberActivity, type Member, type MemberMetadata, type MemberStatus } from './member.js'
import type { Host } from './index.js'

interface Delivery {
  id: string
  text: string
  trace?: Trace
  task?: string
  message?: string
}

interface Execution {
  batchId: string
  tasks: Set<string>
  receivedAt?: string
  progressAt?: string
}

export interface ControllerContext {
  host: Host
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
  private readonly pending: Delivery[] = []
  private current?: Execution
  private scheduled = false
  private fault?: MemberStatus['fault']
  private unread?: Set<string>
  private lastWakeAt?: string
  private latestProgress?: string
  private latestMessage?: string
  private lastResult?: string
  private failure?: string
  private joinedAt?: string
  private covered?: Role
  private chain?: Trace

  constructor(
    metadata: MemberMetadata,
    role: Role,
    private readonly ctx: ControllerContext,
    joinedAt?: string,
  ) {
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
    return this.covered ?? this.member.spec.role
  }
  get covering() {
    return this.covered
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

  cover(role?: Role) {
    this.covered = role
  }
  restore(previous: BoardMember, now: string) {
    this.joinedAt = previous.joinedAt
    this.lastWakeAt = previous.lastWakeAt
    this.clock.lastActiveAt = this.id === 'main' ? now : previous.lastActiveAt
    this.clock.lastProgressAt = previous.lastProgressAt
    this.clock.lastHeartbeatAt = previous.lastHeartbeatAt
    if (this.id === 'main') this.clock.reviewedAt = now
  }
  remember(post: Pick<Message, 'kind' | 'id'>) {
    if (post.kind === 'progress') this.latestProgress = post.id
    else this.latestMessage = post.id
  }
  onBoard(event: Extract<Observation, { type: `board.${string}` }>, time: string) {
    if (event.type === 'board.read') {
      if (event.via === 'read') for (const ref of event.postIds) this.unread?.delete(ref)
      else if (this.id === 'main') this.clock.reviewedAt = time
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

  failBinding(reason: FaultReason) {
    if (this.id === 'main') throw new Error('Main member is host managed')
    if (this.fault) return
    this.clock.pending = false
    const faultId = randomUUID()
    this.fault = { id: faultId, reason, batchId: this.batchId }
    this.ctx.save()
    this.ctx.record({ type: 'member.faulted', role: this.id, faultId, reason, batchId: this.batchId })
    this.ctx.host.log('member fault', this.id + ' ' + reason)
    if (!this.current)
      this.ctx.notice(this.id + ' ' + reason + '. Inspect read_members before recovery.')
  }

  /** @spec Recovery only wakes unstarted work after the failed batch settles.
   * @link docs/sessions.md#recovering-one-member
   */
  recover(faultId: string) {
    if (!this.fault || this.fault.id !== faultId || this.current)
      throw new Error('Recovery requires the current settled member fault')
    this.fault = undefined
    this.ctx.save()
    this.ctx.record({ type: 'member.recovered', role: this.id, faultId })
    this.ctx.host.log('member recovered', this.id)
    if (this.pending.length) this.schedule()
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
    const main = this.id === 'main'
    const missed = !main && !this.busy && this.unread?.size
    const since = main ? this.joinedAt : missed ? this.lastWakeAt : this.current?.receivedAt
    if (!since || this.fault || !this.clock.due(since, now, main)) return
    const time = new Date(now).toISOString()
    this.clock.lastHeartbeatAt = time
    this.ctx.save()
    this.ctx.record({ type: 'member.heartbeat', role: this.id, batchId: this.batchId }, time)
    if (main) this.ctx.host.notify(reviewReminder, 'heartbeat')
    else if (missed) {
      const postIds = [...this.unread!]
      this.unread = undefined
      this.wake(
        'Heartbeat: check unread references with read_messages. Verify prior effects. Do not repeat completed work. ' +
          JSON.stringify(postIds),
        { kind: 'heartbeat', postIds },
        { trace: this.chain },
      )
    } else this.clock.pending = true
  }

  wake(input: string, trigger: Trigger, delivery: Pick<Delivery, 'trace' | 'task'> = {}) {
    const queueId = randomUUID()
    const message = 'postId' in trigger ? trigger.postId : undefined
    this.pending.push({ id: queueId, text: input, message, ...delivery })
    this.ctx.save()
    this.ctx.record({ type: 'member.queued', role: this.id, queueId, trigger })
    this.schedule()
  }

  private schedule() {
    if (!this.current && !this.scheduled && !this.fault && this.pending.length) {
      this.scheduled = true
      queueMicrotask(() => {
        this.scheduled = false
        void this.reconcile()
      })
    }
    this.ctx.changed()
  }

  /** @spec A runner consumes one batch. Later messages stay in the member's inbox.
   * @case id=busy,desc=more references arrive during a turn,expect=a new runner receives them after settlement
   * @link docs/architecture.md#dispatch
   */
  private async reconcile() {
    if (this.ctx.signal.aborted || this.fault || this.current || !this.pending.length) return
    const { member } = this
    const batch = this.pending.splice(0)
    const batchId = randomUUID()
    this.current = { batchId, tasks: new Set(batch.flatMap((item) => (item.task ? [item.task] : []))) }
    const { id } = member.metadata
    this.chain = ancestry(this.unread?.size ? [{ trace: this.chain }, ...batch] : batch)
    this.unread ??= new Set()
    for (const item of batch) if (item.message) this.unread.add(item.message)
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
      const runner = this.ctx.host.runners.create(member)
      const text = await runner.run({ batchId, input, signal: this.ctx.signal })
      if (!this.ctx.signal.aborted) {
        this.lastResult = text
        this.clock.lastActiveAt = new Date().toISOString()
        this.ctx.record(
          { type: 'member.completed', role: id, batchId, detail: text },
          this.clock.lastActiveAt,
        )
      }
    } catch (error) {
      if (this.ctx.signal.aborted) return
      this.unread = undefined
      this.failure = String(error)
      this.clock.lastActiveAt = new Date().toISOString()
      this.ctx.record(
        { type: 'member.failed', role: id, batchId, detail: this.failure },
        this.clock.lastActiveAt,
      )
      this.ctx.host.log('failed', id + ' ' + this.failure)
      this.ctx.notice(`${id} failed: ${this.failure}. Inspect read_members before continuing.`)
    } finally {
      if (!this.unread?.size) this.chain = undefined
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
