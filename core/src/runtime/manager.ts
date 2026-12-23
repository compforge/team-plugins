import type { MessageRouter } from '../board/index.js'
import type { Message } from '../board/message.js'
import type { BoardStore } from '../board/store.js'
import { PlaybookError } from '../errors.js'
import { required, type Playbook, type Role } from '../loader/index.js'
import type { Observation, MessageTrigger } from '../observation/events.js'
import { Controller, type ControllerContext } from './controller.js'
import { LoopGuard } from './loop-guard.js'
import { metadata } from './member.js'
import type { Host } from './index.js'

export function delegationDisabled(playbook: Playbook, role: Role) {
  return role !== playbook.leader && (playbook.config.maxMembers === 0 || role.config.maxMembers === 0)
}

/** @spec Merge direct and exact watch matches before delivery. Heartbeat can request one missed-work check.
 * @case id=overlap,desc=the same member is addressed and watching,expect=one queued reference
 * @link docs/architecture.md#who-wakes-on-a-post
 */
export class MemberManager implements MessageRouter {
  private readonly controllers = new Map<string, Controller>()
  readonly main: Controller
  private readonly context: ControllerContext
  private readonly abort = new AbortController()
  private get signal() {
    return this.abort.signal
  }
  private readonly assigned = new Map<Role, string[]>()
  private readonly watches = new Map<string, Role[]>()
  constructor(
    private playbook: Playbook,
    joinedAt: string,
    private store: BoardStore,
    private host: Host,
    private record: (event: Observation, time?: string) => void,
    save: () => void,
    membership: ControllerContext['membership'],
  ) {
    this.context = {
      host,
      signal: this.signal,
      record,
      save,
      membership,
      notice: (text) => this.notice(text),
      changed: () => {
        this.dirty = true
        this.flushSoon()
      },
    }
    const main = metadata(playbook.name, playbook.leader, 'main')
    this.main = new Controller(main, playbook.leader, this.context, joinedAt)
    this.controllers.set(main.id, this.main)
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
    const role = this.get(id).role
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
      if (receivers.some((id) => this.get(id).role === role)) continue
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
      '. Use read_messages({"ids":["' +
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
      const trace = this.loops.follow(this.get(post.sender).trace, id, trigger, hint)
      if (!trace) return
      this.get(id).wake(hint, trigger, { trace, task: post.task })
    }
  }
  get mainReminderDue() {
    return !this.closed && this.main.reviewDue && this.needsReview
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
    for (const m of this.controllers.values()) {
      if (m === this.main && !this.needsReview) continue
      try {
        m.heartbeat(now)
      } catch (error) {
        this.host.log('heartbeat delivery failed', m.id + ' ' + String(error))
      }
    }
  }
  close() {
    this.abort.abort()
  }

  list() {
    return Array.from(this.controllers.values(), (m) => m.snapshot())
  }
  diagnostics() {
    return Array.from(this.controllers.values(), (m) => m.diagnostics())
  }
  /** @spec Members can discover roles before assignment. Role instructions and execution settings stay out of the directory.
   * @link docs/architecture.md#board-contract
   */
  roles() {
    return [this.playbook.leader, ...this.playbook.roles.values()].map((role) => {
      const leader = role === this.playbook.leader
      const assigned = leader ? 1 : (this.assigned.get(role)?.length ?? 0)
      const maxMembers = leader ? 1 : role.config.maxMembers
      return { id: role.id, description: role.description, watch: [...role.watch], assigned, maxMembers }
    })
  }
  find(id: string) {
    return this.controllers.get(id)
  }
  restore(saved: NonNullable<ReturnType<BoardStore['restore']>>, now: string) {
    for (const previous of saved.members) {
      if (!previous.joinedAt) continue
      if (previous.id === 'main') {
        this.main.restore(previous, now)
        continue
      }
      const role = this.playbook.roles.get(previous.role)
      if (role) this.restoreMember(role, previous.name)?.restore(previous, now)
    }
    for (const post of saved.latest) this.find(post.sender)?.remember(post)
  }
  pendingLoops() {
    return this.loops.pending()
  }
  resolveLoop(id: string, action: 'resume' | 'stop') {
    this.signal.throwIfAborted()
    const held = this.loops.resolve(id, action)
    if (held)
      this.get(held.loop.to).wake(held.hint, held.trigger, {
        task: this.store.read(held.loop.postId).task,
      })
  }
  private freeSlots() {
    return (this.playbook.config.maxMembers ?? Infinity) - (this.controllers.size - 1)
  }
  private playbookLimit() {
    const max = this.playbook.config.maxMembers
    return max === undefined ? undefined : { max, used: this.controllers.size - 1 }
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
    const member = metadata(this.playbook.name, role, name)
    const { id } = member
    if (this.controllers.has(id)) return id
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
    this.controllers.set(id, new Controller(member, role, this.context))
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
      if (this.controllers.has(receiver)) continue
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

  private restoreMember(role: Role, name: string) {
    if (
      delegationDisabled(this.playbook, role) ||
      this.freeSlots() <= 0 ||
      (this.assigned.get(role)?.length ?? 0) >= (role.config.maxMembers ?? Infinity)
    )
      return
    return this.get(this.reserve(role, name))
  }
  get busy() {
    return [...this.controllers.values()].some((m) => m.busy)
  }
  get closed() {
    return this.signal.aborted
  }
  get(id: string) {
    this.signal.throwIfAborted()
    const member = this.controllers.get(id)
    if (!member) throw PlaybookError.unknownMember(id)
    return member
  }
  notice(text: string) {
    this.pendingNotices.push(text)
    this.flushSoon()
  }

  private flushSoon() {
    if (this.scheduled || this.closed) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.closed) return
      if (this.dirty && !this.busy) {
        this.dirty = false
        if (!this.pendingNotices.length)
          this.pendingNotices.push(
            [...this.controllers.values()].some((m) => m.faulted)
              ? 'No runnable work remains. Inspect faulted members in read_members before recovery.'
              : 'All members are idle. Check read_members and the available evidence against the goal. Continue, ask for a decision, report a blocker or deliver.',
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
