import type { MessageRoute, MessageRouter } from '../board/index.js'
import type { Message } from '../board/message.js'
import type { BoardStore } from '../board/store.js'
import { PlaybookError } from '../errors.js'
import { required, type Playbook, type Role } from '../loader/index.js'
import type { Observation, MessageTrigger } from '../observation/events.js'
import { MemberController, type ControllerContext } from './controllers/member/index.js'
import { membersTopic } from './controllers/board/roster.js'
import type { BoardControllers } from './controllers/board/index.js'
import type { Envelope } from './controllers/system.js'
import { metadata } from './member.js'
import type { Host } from './index.js'

export function delegationDisabled(playbook: Playbook, role: Role) {
  return role !== playbook.leader && (playbook.config.maxMembers === 0 || role.config.maxMembers === 0)
}

/** A Main Session owns the canonical role and controller indexes.
 * Local addresses, subscriptions and limits are scoped to each roster.
 */
export class MemberManager {
  private readonly roles = new Map<string, Role>()
  private readonly controllers = new Map<string, MemberController>()

  register(playbook: Playbook) {
    for (const role of [playbook.leader, ...playbook.roles.values()]) this.roles.set(role.identity, role)
  }
  role(identity: string) {
    return this.roles.get(identity)
  }
  add(controller: MemberController) {
    const key = controller.member.metadata.identity
    if (this.controllers.has(key)) throw new Error('Member already registered: ' + key)
    this.controllers.set(key, controller)
  }
  get(identity: string) {
    return this.controllers.get(identity)
  }
  remove(identity: string) {
    this.controllers.delete(identity)
  }
}

/** @spec Merge direct and exact watch matches before delivery.
 * @case id=overlap,desc=the same member is addressed and watching,expect=one delivery
 * @link docs/board.md#消息路由
 */
export class Roster implements MessageRouter {
  private readonly addresses = new Map<string, MemberController>()
  private register(controller: MemberController) {
    this.directory.add(controller)
    this.addresses.set(controller.id, controller)
    if (controller.id !== 'main') this.controllers.change('member.changed')
  }
  readonly main: MemberController
  private readonly context: ControllerContext
  private readonly abort = new AbortController()
  private idle?: AbortController
  private get signal() {
    return this.abort.signal
  }
  private readonly assigned = new Map<Role, string[]>()
  private readonly watches = new Map<string, Role[]>()
  constructor(
    private directory: MemberManager,
    private playbook: Playbook,
    joinedAt: string,
    private store: BoardStore,
    host: Host,
    private controllers: BoardControllers,
    private record: (event: Observation, time?: string) => void,
    save: () => void,
    membership: ControllerContext['membership'],
  ) {
    this.context = {
      host,
      playbook: playbook.name,
      createClient: (member, observer) => host.clients.create(member, observer),
      signal: this.signal,
      record,
      save,
      membership,
      notice: (text) => this.notice(text),
      changed: () => {
        if (this.idle && this.busy) this.expireIdle()
        this.controllers.change('member.changed')
      },
    }
    const main = metadata(playbook.name, playbook.leader, 'main')
    this.main = new MemberController(
      main,
      playbook.leader,
      {
        ...this.context,
        review: true,
        createClient: () => host.main,
        // Delivery cannot itself make the team busy or recursively notify a failed inbox.
        changed() {},
        notice: (text) => host.log('leader delivery failed', text),
      },
      joinedAt,
    )
    this.register(this.main)
    for (const role of [playbook.leader, ...playbook.roles.values()]) {
      for (const topic of role.watch) {
        const watchers = this.watches.get(topic) ?? []
        watchers.push(role)
        this.watches.set(topic, watchers)
      }
    }
  }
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
    if (delegationDisabled(this.playbook, role)) return 'main'
  }
  subscriptions(id: string) {
    const role = this.get(id).role
    if (id !== 'main') return this.subscriber(role) === id ? [...role.watch] : []
    const topics = []
    for (const [topic, roles] of this.watches)
      if (roles.some((target) => this.subscriber(target) === id)) topics.push(topic)
    return topics
  }
  watched(topic: string) {
    return this.watches.has(topic)
  }
  private rosterChanged(role: Role, added: string[], removed: string[]) {
    this.controllers.rosterChanged({
      role: role.id,
      added: Object.freeze(added),
      removed: Object.freeze(removed),
      members: Object.freeze([...(this.assigned.get(role) ?? [])]),
    })
  }
  plan(route: MessageRoute, implicitReply: boolean) {
    const { sender, topic, task } = route
    const size = this.addresses.size
    // Persist the same addresses that receive the post, including for task ownership queries.
    let receivers: string[]
    try {
      receivers = this.resolveReceivers(route, implicitReply)
    } catch (error) {
      // A rejected fanout has no Board entry. Surface a blocked role handoff to Main.
      if (sender !== 'main' && error instanceof PlaybookError)
        this.notice('Post from ' + sender + ' was not published. ' + error.message)
      throw error
    }
    // A role watching its own roster cannot refill its last slot on removal.
    const roles = topic
      ? (this.watches.get(topic) ?? []).filter(
          (role) => topic !== membersTopic(role.id) || this.assigned.has(role),
        )
      : []
    const missing = roles.filter((role) => !this.subscriber(role))
    // Leave allocation to Main if only a subset of the missing roles would fit.
    if (missing.length <= this.freeSlots()) for (const role of missing) this.reserve(role, role.id)
    const recipients = new Map<string, string[]>()
    for (const id of receivers) if (id !== sender) recipients.set(id, [])
    for (const role of roles) {
      if (receivers.some((id) => this.get(id).role === role)) continue
      const id = this.subscriber(role, task) ?? 'main'
      // A missing specialist still needs a capacity notice on a Main-authored message.
      if (id === sender && (id !== 'main' || role === this.playbook.leader)) continue
      const matches = recipients.get(id) ?? []
      matches.push(role.id)
      recipients.set(id, matches)
    }
    return {
      receivers,
      subscribers: [...recipients.keys()],
      deliver: (message: Message) => {
        if (this.addresses.size > size) {
          const additions = Array.from(this.addresses.values()).slice(size)
          for (const [role, group] of Map.groupBy(additions, (m) => m.role))
            this.rosterChanged(
              role,
              group.map((m) => m.id),
              [],
            )
        }
        for (const [id, matches] of recipients) this.deliver(id, message, matches)
      },
    }
  }
  private deliver(id: string, post: Message, roles: string[]) {
    const recipient = this.get(id)
    const trigger: MessageTrigger = {
      kind: roles.length ? 'subscription' : 'direct',
      postId: post.id,
      by: post.sender,
      topic: post.topic,
    }
    const blocked =
      recipient === this.main ? roles.filter((role) => role !== this.playbook.leader.id) : []
    const note = blocked.length
      ? `Matching roles: ${roles.join(', ')}. ${this.quota(blocked)}`
      : undefined
    recipient.source.receive(post, trigger, note)
  }
  get mainReminderDue() {
    return !this.closed && this.main.reviewDue && this.busy
  }
  /** @spec An idle notice belongs to one uninterrupted idle period and one revision of the Board goals.
   * @why Main may still be admitting older deliveries when work resumes.
   * @link docs/harness.md#codex-leader
   */
  system(envelope: Envelope, receiver: string) {
    const member = this.get(receiver)
    if (envelope.source !== 'idle') return member.system(envelope)
    this.idle = new AbortController()
    member.system({ ...envelope, idleSignal: this.idle.signal })
    // An earlier recommendation from the same reconciliation can already have queued work.
    if (this.busy) this.expireIdle()
  }
  expireIdle() {
    this.idle?.abort()
    this.idle = undefined
  }
  reconcileProbes(now: number) {
    for (const member of this.addresses.values()) member.reconcileProbes(now)
  }
  observations() {
    return Array.from(this.addresses.values(), (m) => m.observation())
  }
  /** @spec Persist removal before revoking the seat. A late backend response cannot act as a replacement.
   * @case id=busy-removal,desc=Leader forces removal during admission,expect=cancel only this inbox and report uncertainty
   * @link docs/board.md#移除成员
   */
  async remove(id: string, force: boolean, activationId: string) {
    const controller = this.get(id)
    if (controller === this.main) throw new Error('Cannot remove main')
    if (controller.busy && !force)
      throw new Error('Member is queued or running. Use force to cancel pending work.')
    const { role, member } = controller
    const { identity } = member.metadata
    const { phase, pending, fault } = member.status
    const detail = { phase, pending, force, fault }
    const time = new Date().toISOString()
    this.store.save(
      this.list().filter((m) => m.id !== id),
      {
        time,
        activationId,
        zone: 'members',
        action: 'remove',
        member: id,
        role: role.id,
        identity,
        detail,
      },
    )
    this.store.sessions.delete(identity)
    this.directory.remove(identity)
    this.addresses.delete(id)
    const peers = this.assigned.get(role)!.filter((peer) => peer !== id)
    if (peers.length) this.assigned.set(role, peers)
    else this.assigned.delete(role)
    const closing = controller.close()
    this.record({ type: 'member.removed', role: id, ...detail }, time)
    this.rosterChanged(role, [], [id])
    this.controllers.change('member.changed')
    this.context.host.log(
      'member removed',
      identity + ' phase=' + phase + ' pending=' + pending + ' force=' + force,
    )
    const closed = await closing
    const warning =
      !closed || phase !== 'idle'
        ? 'Execution may still be active. Verify it has stopped and check prior effects before reassigning work.'
        : undefined
    return { playbook: this.playbook.name, member: id, removed: true, ...detail, warning }
  }

  async close() {
    this.expireIdle()
    this.abort.abort()
    const pending = Array.from(this.addresses.values(), (controller) => controller.close())
    for (const m of this.addresses.values()) this.directory.remove(m.member.metadata.identity)
    await Promise.all(pending)
  }

  list() {
    return Array.from(this.addresses.values(), (m) => m.snapshot())
  }
  diagnostics() {
    return Array.from(this.addresses.values(), (m) => m.diagnostics())
  }
  /** @spec Members can discover roles before assignment. Role instructions and execution settings stay out of the directory.
   * @link docs/board.md#角色与成员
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
    return this.addresses.get(id)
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
    for (const post of saved.latest) this.find(post.sender)?.rememberMessage(post.id)
  }
  private freeSlots() {
    return (this.playbook.config.maxMembers ?? Infinity) - (this.addresses.size - 1)
  }
  private playbookLimit() {
    const max = this.playbook.config.maxMembers
    return max === undefined ? undefined : { max, used: this.addresses.size - 1 }
  }
  private quota(roles: string[]) {
    const disabled = roles.filter((id) => this.playbook.roles.get(id)?.config.maxMembers === 0)
    return PlaybookError.memberQuota(roles.join(', '), {
      role: disabled.length ? { id: disabled.join(', '), max: 0 } : undefined,
      playbook: roles.length > disabled.length ? this.playbookLimit() : undefined,
    }).message
  }
  /**
   * @spec The first assignment is the default subscriber. Queued, idle and faulted members retain their slots until explicit removal or close.
   * @case id=queued-limit,desc=`two names before dispatch with maxMembers=1`,expect=`only the first enters the queue`
   * @link docs/board.md#任务归属与容量
   */
  private reserve(role: Role, name: string) {
    const member = metadata(this.playbook.name, role, name)
    const { id } = member
    if (this.addresses.has(id)) return id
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
    const time = new Date().toISOString()
    this.register(new MemberController(member, role, this.context, undefined, time))
    this.record(
      {
        type: 'member.created',
        role: id,
        name,
        definition: role.id,
        first: assigned.length === 1,
      },
      time,
    )
    return id
  }
  /** @spec A bare role selects its task owner or default member. Only Main can add a named peer.
   * @case id=direct-role,desc=an unstaffed role receives direct work,expect=one slot even with a matching watch
   * @link docs/board.md#消息路由
   */
  private resolveReceivers(message: MessageRoute, implicitReply: boolean) {
    const { sender, task } = message
    const resolved = message.receivers.map((receiver) => {
      const [short, name, ...rest] = receiver.split('@')
      if (short && name === short && !rest.length && this.addresses.has(short)) return short
      const role = this.playbook.roles.get(receiver)
      // A reply to a short address must return to the original sender.
      if (implicitReply || !role || !this.assigned.has(role)) return receiver
      return this.subscriber(role, task) ?? receiver
    })
    const receivers = [...new Set(resolved)]
    const addresses: { role: Role; name: string }[] = []
    const counts = new Map<Role, number>()
    for (const receiver of receivers) {
      if (this.addresses.has(receiver)) continue
      if (implicitReply) throw PlaybookError.unknownMember(receiver)
      const [roleId, name = roleId, ...extra] = required(receiver, 'receiver').split('@')
      const role = this.playbook.roles.get(roleId!)
      if (
        (sender !== 'main' && receiver !== roleId) ||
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
    return receivers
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
    return [...this.addresses.values()].some((m) => m !== this.main && m.busy)
  }
  get closed() {
    return this.signal.aborted
  }
  get(id: string) {
    this.signal.throwIfAborted()
    const member = this.find(id)
    if (!member) throw PlaybookError.unknownMember(id)
    return member
  }
  notice(text: string) {
    if (this.closed) return
    this.controllers.notified()
    this.main.source.notice(text)
  }
}
