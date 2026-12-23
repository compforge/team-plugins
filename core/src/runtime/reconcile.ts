import { randomUUID } from 'node:crypto'
import type { MessageRouter } from '../board/index.js'
import type { Message } from '../board/message.js'
import type { BoardStore } from '../board/store.js'
import { PlaybookError } from '../errors.js'
import { required, type Playbook, type Role } from '../loader/index.js'
import type { Observation, Trigger, MessageTrigger } from '../observation/events.js'
import { reviewReminder } from './heartbeat.js'
import { LoopGuard, ancestry } from './loop-guard.js'
import { MemberState, defineMember, type Delivery } from './member.js'
import type { Host } from './index.js'

export function delegationDisabled(playbook: Playbook, role: Role) {
  return role !== playbook.leader && (playbook.config.maxMembers === 0 || role.config.maxMembers === 0)
}

/** @spec Merge direct and exact watch matches before delivery. Heartbeat can request one missed-work check.
 * @case id=overlap,desc=the same member is addressed and watching,expect=one queued reference
 * @link docs/architecture.md#who-wakes-on-a-post
 */
export class Reconciler implements MessageRouter {
  readonly members = new Map<string, MemberState>()
  private readonly assigned = new Map<Role, string[]>()
  private readonly watches = new Map<string, Role[]>()
  constructor(
    private playbook: Playbook,
    private main: MemberState,
    private store: BoardStore,
    private host: Host,
    private signal: AbortSignal,
    private record: (event: Observation, time?: string) => void,
    private save: () => void,
  ) {
    this.members.set(main.member.id, main)
    for (const role of [playbook.leader, ...playbook.roles.values()]) {
      for (const topic of role.watch) {
        const watchers = this.watches.get(topic) ?? []
        watchers.push(role)
        this.watches.set(topic, watchers)
      }
    }
  }
  start() {
    const timer = setInterval(() => this.tick(), 30_000)
    timer.unref?.()
    this.signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  }
  private readonly loops = new LoopGuard((action, loop) => {
    const { id, ...edge } = loop
    this.record({ type: `loop.${action}`, loopId: id, ...edge })
    this.host.log('loop ' + action, id)
    if (action === 'warning' || action === 'paused') {
      const next =
        action === 'paused'
          ? `Notification held. Use playbook_resolve_loop with id ${id} and action resume or stop.`
          : 'Review the latest reports and intervene if needed.'
      this.notice(
        PlaybookError.suspectedLoop(
          `${loop.from} → ${loop.topic ?? 'direct'} → ${loop.to} repeated ${loop.repetitions} times at depth ${loop.depth}. Read post ${loop.postId}. ${next}`,
        ).message,
      )
    }
  })
  get covering() {
    return this.main.covering
  }
  private dirty = false
  private scheduled = false
  private pendingNotices: string[] = []

  private subscriber(role: Role, task?: string) {
    if (role === this.playbook.leader) return 'main'
    const assigned = this.assigned.get(role)
    if (assigned?.length) {
      if (task && assigned.length > 1) {
        const owner = this.store.assigned(role.id, task)
        if (owner && assigned.includes(owner)) return owner
        const sender = this.store.publisher(role.id, task)
        if (sender && assigned.includes(sender)) return sender
      }
      return assigned[0]
    }
    if (role === this.covering || delegationDisabled(this.playbook, role)) return 'main'
  }
  subscriptions(id: string) {
    const role = this.member(id).role
    if (id !== 'main') return this.subscriber(role) === id ? [...role.watch] : []
    const topics = []
    for (const [topic, roles] of this.watches)
      if (roles.some((target) => this.subscriber(target) === id)) topics.push(topic)
    return topics
  }
  plan(message: Message) {
    const { sender, receivers, topic, task } = message
    this.reserveReceivers(sender, receivers)
    const roles = topic ? (this.watches.get(topic) ?? []) : []
    const missing = roles.filter((role) => !this.subscriber(role))
    // Leave allocation to Main if only a subset of the missing roles would fit.
    if (missing.length <= this.freeSlots()) for (const role of missing) this.reserve(role, role.id)
    const recipients = new Map<string, string[]>()
    for (const id of receivers) if (id !== sender) recipients.set(id, [])
    for (const role of roles) {
      if (receivers.some((id) => this.member(id).role === role)) continue
      const id = this.subscriber(role, task) ?? 'main'
      // A missing specialist still needs a capacity notice on a Main-authored message.
      if (id === sender && (id !== 'main' || role === this.main.role || role === this.playbook.leader))
        continue
      const matches = recipients.get(id) ?? []
      matches.push(role.id)
      recipients.set(id, matches)
    }
    return {
      subscribers: [...recipients.keys()],
      deliver: () => {
        for (const [id, matches] of recipients) this.deliver(id, message, matches)
      },
    }
  }
  private deliver(id: string, post: Message, roles: string[]) {
    const author =
      post.sender === 'main' && post.role !== 'leader' ? `leader as ${post.role}` : post.sender
    const hint =
      author +
      ' sent a message' +
      (post.topic ? ' [' + post.topic + ']' : '') +
      '. Use read_msgs({"ids":["' +
      post.id +
      '"]}).'
    if (id === 'main') {
      const blocked = roles.filter((role) => role !== 'leader' && role !== this.covering?.id)
      const reason = blocked.length ? ' ' + this.quota(blocked) : ''
      this.notice(!roles.length ? hint : `${hint} Matching roles: ${roles.join(', ')}.${reason}`)
    } else {
      const trigger: MessageTrigger = {
        kind: roles.length ? 'subscription' : 'direct',
        postId: post.id,
        by: post.sender,
        topic: post.topic,
      }
      const trace = this.loops.follow(this.member(post.sender).trace, id, trigger, hint)
      if (!trace) return
      this.enqueue(id, hint, trigger, { trace, task: post.task })
    }
  }
  get mainReminderDue() {
    const { lastHeartbeatAt, reviewedAt } = this.main.heartbeat
    return (
      !this.closed &&
      !!lastHeartbeatAt &&
      (!reviewedAt || lastHeartbeatAt > reviewedAt) &&
      this.needsReview
    )
  }
  /**
   * @spec Main reviews outstanding coordination even while covering a role.
   * @case id=solo-goal,desc=`only an open goal remains`,expect=`no routine review reminder`
   * @link docs/architecture.md#heartbeat
   */
  private get needsReview() {
    return this.busy || this.loops.pending().length > 0
  }
  private tick() {
    if (this.closed) return
    const now = Date.now()
    for (const m of this.members.values()) {
      const main = m === this.main
      // One idle catch-up for unopened references. Never replay failed work.
      const missed = !main && !m.running && !m.queue.length && !!m.unread?.size
      const since = main ? m.joinedAt : missed ? m.lastWakeAt : m.receivedAt
      if (!since || m.fault || !m.heartbeat.due(since, now, main)) continue
      if (main ? !this.needsReview : !missed && !m.current?.batchId) continue
      const time = new Date(now).toISOString()
      m.heartbeat.lastHeartbeatAt = time
      this.save()
      this.record({ type: 'member.heartbeat', role: m.member.id, batchId: m.current?.batchId }, time)
      try {
        if (main) this.host.notify(reviewReminder, 'heartbeat')
        else if (missed) {
          const postIds = [...m.unread!]
          m.unread = undefined
          this.enqueue(
            m.member.id,
            'Heartbeat: check unread references with read_msgs. Verify prior effects. Do not repeat completed work. ' +
              JSON.stringify(postIds),
            { kind: 'heartbeat', postIds },
            { trace: m.trace },
          )
        } else m.heartbeat.pending = true
      } catch (error) {
        this.host.log('heartbeat delivery failed', m.member.id + ' ' + String(error))
      }
    }
  }
  pendingLoops() {
    return this.loops.pending()
  }
  resolveLoop(id: string, action: 'resume' | 'stop') {
    this.signal.throwIfAborted()
    const held = this.loops.resolve(id, action)
    if (held)
      this.enqueue(held.loop.to, held.hint, held.trigger, {
        task: this.store.read(held.loop.postId).task,
      })
  }
  private freeSlots() {
    return (this.playbook.config.maxMembers ?? Infinity) - (this.members.size - 1)
  }
  private playbookLimit() {
    const max = this.playbook.config.maxMembers
    return max === undefined ? undefined : { max, used: this.members.size - 1 }
  }
  private quota(roles: string[]) {
    const disabled = roles.filter((id) => this.playbook.roles.get(id)?.config.maxMembers === 0)
    return PlaybookError.memberQuota(roles.join(', '), {
      role: disabled.length ? { id: disabled.join(', '), max: 0 } : undefined,
      playbook: roles.length > disabled.length ? this.playbookLimit() : undefined,
    }).message
  }
  /**
   * @spec The first assignment is the default subscriber. Queued, idle and faulted members retain their slots for this activation.
   * @case id=queued-limit,desc=`two names before dispatch with maxMembers=1`,expect=`only the first enters the queue`
   * @link docs/architecture.md#from-an-inbox-to-a-turn
   */
  private reserve(role: Role, name: string) {
    const member = defineMember(this.playbook.name, role, name)
    const { id } = member
    if (this.members.has(id)) return id
    const assigned = this.assigned.get(role) ?? []
    const { maxMembers } = role.config
    const roleFull = maxMembers !== undefined && assigned.length >= maxMembers
    if (roleFull || !this.freeSlots())
      throw PlaybookError.memberQuota(
        id,
        {
          role: roleFull ? { id: role.id, max: maxMembers } : undefined,
          playbook: !this.freeSlots() ? this.playbookLimit() : undefined,
        },
        assigned,
      )
    assigned.push(id)
    this.assigned.set(role, assigned)
    this.members.set(id, new MemberState(member))
    this.record({
      type: 'member.created',
      role: id,
      name,
      definition: role.id,
      first: assigned.length === 1,
    })
    return id
  }
  private reserveReceivers(id: string, receivers: string[]) {
    const addresses: { role: Role; name: string }[] = []
    const counts = new Map<Role, number>()
    for (const receiver of receivers) {
      if (this.members.has(receiver)) continue
      const [roleId, name = roleId, ...extra] = required(receiver, 'receiver').split('@')
      const role = this.playbook.roles.get(roleId!)
      if (
        id !== 'main' ||
        !role ||
        !name ||
        extra.length ||
        (name === role.id
          ? receiver !== role.id
          : name.length > 32 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
      )
        throw PlaybookError.unknownMember(receiver)
      const count = (counts.get(role) ?? this.assigned.get(role)?.length ?? 0) + 1
      if (count > (role.config.maxMembers ?? Infinity))
        throw PlaybookError.memberQuota(
          receiver,
          {
            role: { id: role.id, max: role.config.maxMembers! },
          },
          this.assigned.get(role),
        )
      counts.set(role, count)
      addresses.push({ role, name })
    }
    if (addresses.length > this.freeSlots())
      throw PlaybookError.memberQuota(
        receivers.join(', '),
        { playbook: this.playbookLimit() },
        [...counts.keys()].flatMap((role) => this.assigned.get(role) ?? []),
      )
    for (const { role, name } of addresses) this.reserve(role, name)
  }

  restore(role: Role, name: string) {
    if (
      delegationDisabled(this.playbook, role) ||
      this.freeSlots() <= 0 ||
      (this.assigned.get(role)?.length ?? 0) >= (role.config.maxMembers ?? Infinity)
    )
      return
    return this.member(this.reserve(role, name))
  }
  recovered(m: MemberState) {
    if (m.queue.length) this.dirty = true
    this.reconcile()
  }
  get busy() {
    return [...this.members.values()].some((m) => m.running || (!m.fault && m.queue.length))
  }
  get closed() {
    return this.signal.aborted
  }
  private member(id: string) {
    this.signal.throwIfAborted()
    const member = this.members.get(id)
    if (!member) throw PlaybookError.unknownMember(id)
    return member
  }
  notice(text: string) {
    this.pendingNotices.push(text)
    this.reconcile()
  }
  private enqueue(
    id: string,
    input: string,
    trigger: Trigger,
    delivery: Pick<Delivery, 'trace' | 'task'> = {},
  ) {
    const m = this.member(id)
    const queueId = randomUUID()
    const message = 'postId' in trigger ? trigger.postId : undefined
    m.queue.push({ id: queueId, text: input, message, ...delivery })
    if (m.joinedAt && !m.running) this.save()
    this.record({ type: 'member.queued', role: id, queueId, trigger })
    this.dirty = true
    this.reconcile()
  }
  /** @spec A runner consumes one batch. Later messages stay in the member's inbox.
   * @case id=busy,desc=more references arrive during a turn,expect=a new runner receives them after settlement
   * @link docs/architecture.md#dispatch
   */
  private async dispatch(state: MemberState) {
    const { member } = state
    const batch = state.queue.splice(0)
    const batchId = randomUUID()
    state.current = { batchId, tasks: new Set(batch.flatMap((item) => (item.task ? [item.task] : []))) }
    const { id } = member
    state.trace = ancestry(state.unread?.size ? [state, ...batch] : batch)
    state.unread ??= new Set()
    for (const item of batch) if (item.message) state.unread.add(item.message)
    const input = batch.map((item) => item.text).join('\n')
    state.failure = undefined
    state.lastResult = undefined
    try {
      if (state.joinedAt) this.save()
      this.record({
        type: 'member.dispatched',
        role: id,
        batchId,
        queueIds: batch.map((item) => item.id),
      })
      this.host.log('dispatch', id + ' batch=' + batchId)
      const runner = this.host.runners.create(member)
      const text = await runner.run({ batchId, input, signal: this.signal })
      if (!this.signal.aborted) {
        state.lastResult = text
        state.heartbeat.lastActiveAt = new Date().toISOString()
        this.record(
          { type: 'member.completed', role: id, batchId, detail: text },
          state.heartbeat.lastActiveAt,
        )
      }
    } catch (error) {
      if (this.signal.aborted) return
      state.unread = undefined
      state.failure = String(error)
      state.heartbeat.lastActiveAt = new Date().toISOString()
      this.record(
        { type: 'member.failed', role: id, batchId, detail: state.failure },
        state.heartbeat.lastActiveAt,
      )
      this.host.log('failed', id + ' ' + state.failure)
      this.notice(`${id} failed: ${state.failure}. Inspect playbook_status before continuing.`)
    } finally {
      if (!state.unread?.size) state.trace = undefined
      state.heartbeat.pending = false
      state.current = undefined
      if (!this.signal.aborted) {
        this.save()
        this.host.log('settled', id)
        this.reconcile()
      }
    }
  }

  // Coalesce wakeups by member. Only dispatch takes items off the queue.
  // Writes during a turn stay dirty until settlement, even after Board reads.
  private reconcile() {
    if (this.scheduled || this.closed) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.closed) return
      for (const m of this.members.values()) {
        if (m.fault || m.running || !m.queue.length) continue
        void this.dispatch(m)
      }
      if (this.dirty && !this.busy) {
        this.dirty = false
        if (!this.pendingNotices.length)
          this.pendingNotices.push(
            [...this.members.values()].some((m) => m.fault)
              ? 'No runnable work remains. Inspect faulted members in playbook_status before recovery.'
              : 'All members are idle. Check playbook_status and the available evidence against the goal. Continue, ask for a decision, report a blocker or deliver.',
          )
      }
      if (this.pendingNotices.length) {
        const notice = this.pendingNotices.splice(0).join('\n')
        try {
          this.host.notify(notice)
        } catch (error) {
          this.host.log('leader delivery failed', String(error))
        }
      }
    })
  }
}
