import {
  activationEvent,
  type FaultReason,
  type Observation,
  type PlaybookEvent,
  type Trigger,
} from '../observation/events.js'
import { redactFreeText } from '../observation/store.js'
import { Heartbeat, reviewReminder, progressReminder } from './heartbeat.js'
import { LoopGuard, ancestry, type Trace } from './loop-guard.js'
import { PlaybookError } from '../errors.js'
import { BoardStore, identity, type BoardOperation, type BoardScope } from '../board/store.js'
import { randomUUID } from 'node:crypto'
import { Board, memberState, type BoardMember, type Post } from '../board/index.js'
import { required, type Playbook, type Role } from '../loader/index.js'

/** One invocation covers a batch through the end of its work, not just admission. */
export interface Host {
  cwd?: string
  nativeModel?: string
  run(role: Role, input: string, signal: AbortSignal, batchId: string, memberId: string): Promise<string>
  observe?(event: PlaybookEvent): void
  notify(input: string, kind?: 'heartbeat'): void

  log(event: string, detail: string): void
}

export function delegationDisabled(playbook: Playbook, role: Role) {
  return role !== playbook.leader && (playbook.config.maxMembers === 0 || role.config.maxMembers === 0)
}

interface MessageInput {
  content: string
  kind?: Post['kind']
  key?: string
  receivers?: string[]
  task?: string
  replyTo?: string
}

function messageView({ topic, input, ...post }: Post) {
  const data = input as { text?: string; receivers?: string[]; task?: string; replyTo?: string } | null
  return {
    ...post,
    key: topic || undefined,
    content: data?.text ?? JSON.stringify(input),
    receivers: data?.receivers,
    task: data?.task,
    replyTo: data?.replyTo,
  }
}

interface Question {
  member: string
  question: string
  batchId?: string
}

// Only explicit Board fields identify work. Never infer a task from assignment prose.
function reference(input: unknown, key: 'task' | 'revision') {
  if (!input || typeof input !== 'object') return
  const value = (input as Record<string, unknown>)[key]
  if (typeof value === 'string' && value.trim()) return value
}

interface Delivery {
  id: string
  text: string
  trace?: Trace
  task?: string
  message?: string
  updateFor?: string
}
interface Member {
  id: string
  name: string
  role: Role
  heartbeat: Heartbeat
  trace?: Trace
  queue: Delivery[]
  unread?: Set<string>
  tasks?: Set<string>
  batchId?: string
  fault?: { id: string; reason: FaultReason; batchId?: string }
  joinedAt?: string
  lastWakeAt?: string
  latestProgress?: string
  latestCollaboration?: string
  receivedAt?: string
  progressAt?: string
  running: boolean
  lastResult?: string
  failure?: string
}

/**
 * @spec An activation binds one shared Board and owns one serial inbox per member. Hosts decide whether a stored member session can resume.
 * @case id=relay,desc=`review asks for a revision`,expect=`developer receives the queued hint from the Board`
 * @link docs/architecture.md
 */
export class PlaybookRun {
  readonly id = randomUUID()
  readonly board: Board
  private readonly members = new Map<string, Member>()
  private readonly assigned = new Map<Role, string[]>()
  private readonly questions = new Map<string, Question>()
  private readonly controller = new AbortController()
  private readonly main: Member
  private readonly store: BoardStore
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
          `${loop.from} → ${loop.topic} → ${loop.to} repeated ${loop.repetitions} times at depth ${loop.depth}. Read post ${loop.postId}. ${next}`,
        ).message,
      )
    }
  })
  private get covering() {
    return this.main.role === this.playbook.leader ? undefined : this.main.role
  }
  private dirty = false
  private scheduled = false
  private pendingNotices: string[] = []

  constructor(
    readonly playbook: Playbook,
    readonly goal: string,
    private host: Host,
    scope?: BoardScope,
  ) {
    required(goal, 'goal')
    const joinedAt = new Date().toISOString()
    this.main = {
      id: 'main',
      name: 'main',
      role: playbook.leader,
      joinedAt,
      queue: [],
      running: false,
      heartbeat: new Heartbeat(),
    }
    this.main.heartbeat.lastActiveAt = joinedAt
    this.members.set(this.main.id, this.main)
    this.store = new BoardStore(scope, playbook.name, this.id)
    this.board = new Board(
      playbook,
      this.store,
      (id) => this.role(id),
      () => this.roster(),
      (role, post) => {
        if (role === playbook.leader) return 'main'
        const assigned = this.assigned.get(role)
        if (assigned?.length) {
          const task = reference(post?.input, 'task')
          if (task && assigned.length > 1) {
            const owner = playbook.spec === '0.4' && this.store.assigned(role.id, task)
            if (owner && assigned.includes(owner)) return owner
            const sender = this.store.publisher(role.id, task, reference(post?.input, 'revision'))
            if (sender && assigned.includes(sender)) return sender
          }
          return assigned[0]
        }
        if (role === this.covering || delegationDisabled(playbook, role)) return 'main'
      },
      (missing) => {
        // Leave allocation to the Leader when only some new subscribers would fit.
        if (missing.length > this.freeSlots()) return
        for (const role of missing) this.reserve(role, role.id)
      },
      (id, post, roles) => {
        const author =
          post.sender === 'main' && post.role !== 'leader' ? `leader as ${post.role}` : post.sender
        const hint =
          playbook.spec === '0.4'
            ? `${author} sent a message. Use read_messages({"ids":["${post.id}"]}).`
            : `${author} published ${post.topic}. Read it via board_read(id="${post.id}").`
        if (id === 'main') {
          const blocked = roles.filter((role) => role !== 'leader' && role !== this.covering?.id)
          const reason = blocked.length ? ' ' + this.quota(blocked) : ''
          this.notice(!roles.length ? hint : `${hint} Matching roles: ${roles.join(', ')}.${reason}`)
        } else {
          const trigger = {
            kind: 'subscription' as const,
            postId: post.id,
            by: post.sender,
            topic: post.topic,
          }
          const trace = this.loops.follow(this.member(post.sender).trace, id, trigger, hint)
          if (!trace) return
          // A revision needs its own handoff. Reading a tool result while finishing
          // an earlier batch must not consume the next candidate as a live update.
          const task = reference(post.input, 'task')
          const member = this.member(id)
          const updateFor =
            playbook.spec !== '0.4' &&
            task &&
            !reference(post.input, 'revision') &&
            member.tasks?.has(task)
              ? member.batchId
              : undefined
          const direct = playbook.spec === '0.4' && roles.length === 0
          this.enqueue(id, hint, direct ? { ...trigger, kind: 'direct' } : trigger, {
            trace,
            task,
            updateFor,
          })
        }
      },
      (event, time = new Date().toISOString(), detail) => {
        const m = this.member(event.role)
        if (event.type === 'board.read' && event.via === 'read')
          for (const ref of event.postIds) m.unread?.delete(ref)
        const heartbeat = m.heartbeat
        if (event.type !== 'board.read') heartbeat.lastActiveAt = time
        if (event.type === 'board.published') {
          if (event.kind === 'progress') {
            m.latestProgress = event.postId
            heartbeat.lastProgressAt = time
            heartbeat.pending = false
          } else {
            m.latestCollaboration = event.postId
            const task = reference(event.input, 'task')
            if (task) m.tasks?.add(task)
          }
        }
        if (
          event.type === 'board.read' &&
          m === this.main &&
          ['members', 'goals', 'list', 'search'].includes(event.via)
        ) {
          heartbeat.reviewedAt = time
        }
        switch (event.type) {
          case 'board.goal_added':
            this.operation(m, 'goals', 'add', { text: event.input, createdAt: time }, time)
            break
          case 'board.goal_completed':
            this.operation(m, 'goals', 'complete', detail, time)
            break
          case 'board.published':
            this.operation(m, 'messages', 'publish', detail, time)
            break
          case 'board.read': {
            const zone = event.via === 'members' || event.via === 'goals' ? event.via : 'messages'
            this.operation(
              m,
              zone,
              zone === 'messages' ? event.via : 'read',
              zone === 'messages' ? { postIds: event.postIds } : undefined,
              time,
            )
          }
        }
        this.record(
          event.type === 'board.read' || event.type === 'board.published'
            ? { ...event, batchId: m.batchId }
            : event,
          time,
        )
      },
    )
    try {
      const saved = this.store.restore()
      if (host.observe) this.record(activationEvent(playbook), joinedAt)
      if (saved) this.resume(saved, joinedAt)
      if (!saved?.goals.some((g) => g.text === goal)) {
        if (saved && saved.goals.length >= this.board.maxGoals) {
          this.notice(
            PlaybookError.goalQuota(this.board.maxGoals).message +
              ' This request is not on the Board yet.',
          )
        } else this.board.addGoal('main', goal)
      }
    } catch (error) {
      this.store.close()
      throw error
    }
    const timer = setInterval(() => this.tick(), 30_000)
    timer.unref?.()
    this.controller.signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  }
  private identity(m: Member) {
    return identity(this.playbook.name, m === this.main ? 'leader' : m.role.id, m.name)
  }

  private operation(
    m: Member,
    zone: BoardOperation['zone'],
    action: string,
    detail?: unknown,
    time = new Date().toISOString(),
  ) {
    this.store.save(this.roster(), {
      time,
      activationId: this.id,
      zone,
      action,
      member: m.id,
      role: m.role.id,
      identity: this.identity(m),
      detail,
    })
  }

  /** @spec Restore shared evidence and identities. Bindings, work queues and capabilities belong to the new activation.
   * @link docs/architecture.md#board-contract
   */
  private resume(saved: NonNullable<ReturnType<BoardStore['restore']>>, time: string) {
    this.board.restore(saved)
    for (const previous of saved.members) {
      let member = this.main
      if (previous.id !== 'main') {
        const role = this.playbook.roles.get(previous.role)
        if (
          !role ||
          delegationDisabled(this.playbook, role) ||
          this.freeSlots() <= 0 ||
          (this.assigned.get(role)?.length ?? 0) >= (role.config.maxMembers ?? Infinity)
        )
          continue
        member = this.member(this.reserve(role, previous.name))
      }
      member.joinedAt = previous.joinedAt
      member.lastWakeAt = previous.lastWakeAt
      member.heartbeat.lastActiveAt = member === this.main ? time : previous.lastActiveAt
      member.heartbeat.lastProgressAt = previous.lastProgressAt
      member.heartbeat.lastHeartbeatAt = previous.lastHeartbeatAt
    }
    for (const post of saved.latest) {
      const m = this.members.get(post.sender)
      if (!m) continue
      if (post.kind === 'progress') m.latestProgress = post.id
      else m.latestCollaboration = post.id
    }
    this.main.heartbeat.reviewedAt = time
    this.operation(this.main, 'members', saved.members.length ? 'resume' : 'join', undefined, time)
  }

  // History reads never append to the log being paged through.
  history(id: string, after = 0) {
    this.member(id)
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid Board history cursor')
    return this.store.history(after)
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
    return this.busy || this.questions.size > 0 || this.loops.pending().length > 0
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
      if (main ? !this.needsReview : (!missed && !m.batchId) || this.waiting(m.id)) continue
      const time = new Date(now).toISOString()
      m.heartbeat.lastHeartbeatAt = time
      this.store.save(this.roster())
      this.record({ type: 'member.heartbeat', role: m.id, batchId: m.batchId }, time)
      try {
        if (main) this.host.notify(reviewReminder, 'heartbeat')
        else if (missed) {
          const postIds = [...m.unread!]
          m.unread = undefined
          this.enqueue(
            m.id,
            'Heartbeat: check unread references with read_messages. Verify prior effects. Do not repeat completed work. ' +
              JSON.stringify(postIds),
            { kind: 'heartbeat', postIds },
            { trace: m.trace },
          )
        } else m.heartbeat.pending = true
      } catch (error) {
        this.host.log('heartbeat delivery failed', m.id + ' ' + String(error))
      }
    }
  }
  private waiting(id: string) {
    return [...this.questions.values()].some((q) => q.member === id)
  }
  takeReminder(id: string) {
    const m = this.member(id)
    if (!m.batchId || m.fault || this.waiting(id)) return
    if (!m.heartbeat.pending) return
    m.heartbeat.pending = false
    m.heartbeat.deliveredAt = Date.now()
    return this.playbook.spec === '0.4'
      ? 'Share meaningful progress on the Board using kind progress. For blockers address main with a collaboration message.'
      : progressReminder
  }
  resolveLoop(id: string, action: 'resume' | 'stop') {
    this.open()
    const held = this.loops.resolve(id, action)
    if (held) this.enqueue(held.loop.to, held.hint, held.trigger)
  }
  /**
   * @spec A binding or receipt admits a member. Only receipt advances its last wake time.
   * @case id=rebind,desc=`a session is replaced`,expect=`the original join time survives`
   * @link docs/architecture.md#board-contract
   */
  private roster() {
    const roster: BoardMember[] = []
    for (const m of this.members.values()) {
      if (!m.joinedAt) continue
      roster.push({
        id: m.id,
        identity: this.identity(m),
        name: m.name,
        role: m.role.id,
        state: memberState(m),
        joinedAt: m.joinedAt,
        lastWakeAt: m.lastWakeAt,
        ...m.heartbeat.times(),
      })
    }
    return roster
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
    const id = name === role.id ? name : role.id + '@' + name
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
    this.members.set(id, { id, name, role, heartbeat: new Heartbeat(), queue: [], running: false })
    this.record({
      type: 'member.created',
      role: id,
      name,
      definition: role.id,
      first: assigned.length === 1,
    })
    return id
  }
  private record(event: Observation, time?: string) {
    try {
      this.host.observe?.({
        ...event,
        id: randomUUID(),
        activationId: this.id,
        time: time ?? new Date().toISOString(),
      })
    } catch (error) {
      this.host.log('observation failed', String(error))
    }
  }
  /**
   * @spec Hosts call this only when opening a new session, before acknowledging receipt.
   * @case id=replace-session,desc=`same member, new session`,expect=`link shared evidence without replaying prior work`
   * @link docs/sessions.md#the-host-contract
   */
  newSessionPrompt(id: string, input: string) {
    const member = this.member(id)
    if (!member.lastWakeAt) return input
    const { latestProgress, latestCollaboration } = member
    if (this.playbook.spec === '0.4')
      return [
        'Fresh session for ' +
          id +
          '. Read read_goals and check prior effects before acting on current work.',
        ...[latestProgress, latestCollaboration]
          .filter(Boolean)
          .map((message) => 'read_messages(' + JSON.stringify({ ids: [message] }) + ')'),
        input,
      ].join('\n')
    return [
      `Fresh session for ${id}. Check board_goals for current priorities. Only act on the current assignment. Verify prior effects before continuing and ask the Leader if context is missing.`,
      latestProgress && `Your latest progress: board_read(id="${latestProgress}").`,
      latestCollaboration && `Your latest collaboration post: board_read(id="${latestCollaboration}").`,
      input,
    ]
      .filter(Boolean)
      .join('\n')
  }
  private sessionTarget(m: Member, backend: string) {
    const { harness, model } = m.role.config
    return {
      backend,
      harness: harness && harness !== 'native' ? harness : backend,
      model: model ?? (backend === 'acp' ? undefined : this.host.nativeModel),
      cwd: this.host.cwd,
    }
  }

  /** A returning child must never claim a different member's invitation. */
  canBindSession(id: string, backend: string, session: string) {
    for (const ref of this.store.sessions.values()) {
      if (ref.id === session && ref.backend === backend)
        return this.previousSession(id, backend) === session
    }
    return true
  }

  /**
   * @spec One private session reference per Board member. Only a compatible host may try it.
   * @case id=resume-member,desc=Main reopens its Board,expect=the same member can resume without replaying work
   * @link docs/sessions.md#reopening-a-board
   */
  previousSession(id: string, backend: string) {
    const m = this.member(id)
    if (!m.joinedAt) return
    const ref = this.store.sessions.get(this.identity(m))
    if (!ref || ref.backend !== backend) return
    const target = this.sessionTarget(m, backend)
    if (ref.harness === target.harness && ref.model === target.model && ref.cwd === target.cwd)
      return ref.id
  }

  bound(role: string, backend: string, session?: string) {
    const m = this.members.get(role)
    if (this.closed || !m) return
    const time = new Date().toISOString()
    const key = this.identity(m)
    const prior = this.store.sessions.get(key)
    if (prior && (!session || this.previousSession(role, backend) !== session))
      this.notice(role + ' started a fresh session. Check prior effects and supply missing context.')
    if (session) this.store.sessions.set(key, { id: session, ...this.sessionTarget(m, backend) })
    else this.store.sessions.delete(key)
    if (!m.joinedAt) {
      m.joinedAt = time
      this.operation(m, 'members', 'join', undefined, time)
    } else this.store.save(this.roster())
    this.record({ type: 'member.bound', role, backend, session }, time)
  }
  released(role: string, session: string) {
    if (this.closed || !this.members.has(role)) return
    const key = this.identity(this.member(role))
    if (this.store.sessions.get(key)?.id !== session) return
    // Releasing a live binding frees a slot. Keep the session ID until a successor binds.
    this.record({ type: 'member.released', role, session })
    this.host.log('member released', role + ' session=' + session)
  }
  /**
   * @spec Observe the root conversation for the lifetime of the activation, including idle gaps.
   * @case id=idle-followup,desc=Human asks to continue after work drains,expect=Local observation without a Board post or a wakeup
   * @link docs/observation.md#leader-coordination
   */
  userInput(input?: string) {
    if (!this.closed) this.record({ type: 'user.input', input })
  }
  leaderAction(role: string, action: Extract<Observation, { type: 'leader.action' }>['action']) {
    const member = this.members.get(role)
    if (!this.closed && member)
      this.record({ type: 'leader.action', action, role, batchId: member.batchId })
  }
  received(role: string) {
    const m = this.members.get(role)
    if (this.closed || !m?.batchId || m.fault || m.receivedAt) return
    m.receivedAt = new Date().toISOString()
    if (!m.joinedAt) {
      m.joinedAt = m.receivedAt
      this.operation(m, 'members', 'join', undefined, m.receivedAt)
    }
    m.lastWakeAt = m.receivedAt
    m.heartbeat.lastActiveAt = m.receivedAt
    this.operation(m, 'members', 'wake', undefined, m.receivedAt)
    this.record({ type: 'member.received', role, batchId: m.batchId }, m.receivedAt)
  }
  progress(
    id: string,
    batchId: string | undefined,
    text?: string,
    metadata?: { receivers?: string[] },
    key?: string,
  ) {
    const m = this.member(id)
    if (m === this.main) {
      if (batchId !== undefined) throw new Error('Main member has no dispatched batch')
      return this.board.report(id, required(text, 'text'), metadata, key)
    }
    if (!batchId || m.fault || m.batchId !== batchId || !m.receivedAt)
      throw new Error('Progress requires the current received batch')
    const post = text === undefined ? undefined : this.board.report(id, text, metadata, key)
    m.progressAt = post?.createdAt ?? new Date().toISOString()
    m.heartbeat.lastActiveAt = m.progressAt
    if (!post) this.store.save(this.roster())
    this.record({ type: 'member.progress', role: id, batchId }, m.progressAt)
    return post
  }

  /**
   * @spec The host revokes the binding and rejects any active turn. Freeze only future dispatches for this member.
   * @case id=lost-turn,desc=`a second input is queued during a lost turn`,expect=`only the second input runs after recovery`
   * @link docs/sessions.md#recovering-one-member
   */
  fault(role: string, reason: FaultReason) {
    const m = this.member(role)
    if (m === this.main) throw new Error('Main member is host managed')
    if (m.fault) return
    m.heartbeat.pending = false
    const faultId = randomUUID()
    m.fault = { id: faultId, reason, batchId: m.batchId }
    this.store.save(this.roster())
    this.record({ type: 'member.faulted', role, faultId, reason, batchId: m.batchId })
    this.host.log('member fault', role + ' ' + reason)
    // A rejected turn delivers the failure notice at settlement.
    if (!m.running) this.notice(role + ' ' + reason + '. Inspect playbook_status before recovery.')
  }
  recover(role: string, faultId: string) {
    const m = this.member(role)
    if (!m.fault || m.fault.id !== faultId || m.running)
      throw new Error('Recovery requires the current settled member fault')
    m.fault = undefined
    if (m.queue.length) this.dirty = true
    this.store.save(this.roster())
    this.record({ type: 'member.recovered', role, faultId })
    this.host.log('member recovered', role)
    this.reconcile()
  }
  get busy() {
    return [...this.members.values()].some((m) => m.running || (!m.fault && m.queue.length))
  }
  get closed() {
    return this.controller.signal.aborted
  }
  private open() {
    this.controller.signal.throwIfAborted()
  }
  private member(id: string) {
    this.open()
    const member = this.members.get(id)
    if (!member) throw PlaybookError.unknownMember(id)
    return member
  }
  role(id: string) {
    this.open()
    return this.member(id).role
  }

  /**
   * @spec Only an explicit Leader switch selects a covered role's writers. Receiving a post never changes the selection.
   * @spec Require a reason before changing writers. Only the Leader can judge whether delegation is feasible.
   * @link docs/architecture.md#from-an-inbox-to-a-turn
   * @case id=restore-leader,desc=`switch back to leader`,expect=`covered tools are no longer available`
   */
  cover(roleId: string, reason?: string) {
    this.open()
    const role = roleId === 'leader' ? this.playbook.leader : this.playbook.roles.get(roleId)
    if (!role) throw PlaybookError.unknownRole(roleId)
    const detail =
      role === this.playbook.leader
        ? { role: roleId }
        : {
            role: roleId,
            reason: redactFreeText(
              required(reason, 'reason explaining why delegation is unavailable').trim(),
            ),
          }
    const time = new Date().toISOString()
    this.main.role = role
    this.operation(this.main, 'members', 'cover', detail, time)
    this.record({ type: 'main.cover', ...detail }, time)
    this.host.log('leader role', roleId)
    return role
  }

  /** @spec Resolve the complete address list before reserving any slots. A message is shared even with no receivers.
   * @case id=fanout,desc=one receiver also watches the key,expect=one delivery
   * @link docs/architecture.md#board-contract
   */
  sendMessage(id: string, input: MessageInput) {
    const sender = this.member(id)
    if (this.playbook.spec !== '0.4') throw new Error('Messages require spec 0.4')
    const { content, key, replyTo, kind = 'collaboration' } = input
    required(content, 'content')
    if (kind !== 'progress' && kind !== 'collaboration') throw new Error('Invalid message kind')
    if (key !== undefined) required(key, 'key')
    const original = replyTo === undefined ? undefined : this.store.read(required(replyTo, 'replyTo'))
    const task =
      input.task ??
      reference(original?.input, 'task') ??
      (sender.tasks?.size === 1 ? [...sender.tasks][0] : undefined)
    if (task !== undefined) required(task, 'task')
    const receivers = [...new Set(input.receivers ?? (original ? [original.sender] : []))]
    this.reserveReceivers(id, receivers)
    const meta = { receivers, task, replyTo }
    if (kind === 'progress') return messageView(this.progress(id, sender.batchId, content, meta, key)!)
    return messageView(this.board.message(id, key, { ...meta, text: content }, receivers))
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
        throw PlaybookError.memberQuota(receiver, {
          role: { id: role.id, max: role.config.maxMembers! },
        })
      counts.set(role, count)
      addresses.push({ role, name })
    }
    if (addresses.length > this.freeSlots())
      throw PlaybookError.memberQuota(receivers.join(', '), { playbook: this.playbookLimit() })
    for (const { role, name } of addresses) this.reserve(role, name)
  }

  readMessage(id: string, message: string) {
    return messageView(this.board.read(id, message))
  }

  private legacy() {
    if (this.playbook.spec === '0.4')
      throw new Error('Use send_message with receivers or replyTo for spec 0.4')
  }

  delegate(roleId: string, task: string, name: string) {
    this.legacy()
    this.open()
    const role = this.playbook.roles.get(roleId)
    if (!role) throw PlaybookError.unknownRole(roleId)
    required(task, 'task')
    if (
      name !== role.id &&
      (typeof name !== 'string' || name.length > 32 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
    )
      throw new Error('Expected a member name of up to 32 lowercase letters, digits and single hyphens')
    const id = this.reserve(role, name)
    this.enqueue(id, 'Leader assignment: ' + task, { kind: 'assignment' })
    return id
  }

  ask(id: string, question: string) {
    this.legacy()
    const m = this.member(id)
    if (m === this.main) throw new Error('Main member cannot ask itself')
    m.heartbeat.pending = false
    m.heartbeat.lastActiveAt = new Date().toISOString()
    this.store.save(this.roster())
    const key = randomUUID()
    this.questions.set(key, { member: id, question: required(question, 'question'), batchId: m.batchId })
    this.record(
      { type: 'question.raised', questionId: key, role: id, detail: question },
      m.heartbeat.lastActiveAt,
    )
    this.notice(
      `${id} asks [${key}]: ${question}\nResolve it or ask the user, then call playbook_answer with this ID.`,
    )
    return key
  }
  answer(key: string, text: string) {
    this.legacy()
    this.open()
    const pending = this.questions.get(key)
    if (!pending) throw new Error('Unknown or already answered question')
    required(text, 'answer')
    this.record({ type: 'question.answered', questionId: key, role: pending.member, detail: text })
    this.enqueue(
      pending.member,
      `Leader answer to "${pending.question}": ${text}`,
      { kind: 'answer', questionId: key },
      { updateFor: pending.batchId },
    )
    this.questions.delete(key)
  }

  status() {
    return {
      playbook: this.playbook.name,
      activation: this.id,
      goal: this.goal,
      maxGoals: this.board.maxGoals,
      maxMembers: this.playbook.config.maxMembers,
      covering: this.covering?.id,

      loops: this.loops.pending(),
      questions:
        this.playbook.spec === '0.4'
          ? undefined
          : Object.fromEntries(
              Array.from(this.questions, ([key, { member, question }]) => [key, { member, question }]),
            ),
      members: Array.from(this.members, ([id, m]) => ({
        id,
        identity: this.identity(m),
        name: m.name,
        role: m.role.id,
        config: { ...m.role.config },
        state: memberState(m),
        running: m.running,
        batchId: m.batchId,
        receivedAt: m.receivedAt,
        progressAt: m.progressAt,
        ...m.heartbeat.times(),
        fault: m.fault && { ...m.fault },
        queued: m.queue.length,
        lastResult: m.lastResult,
        failure: m.failure,
      })),
    }
  }

  private notice(text: string) {
    this.pendingNotices.push(text)
    this.reconcile()
  }
  /**
   * @spec Only a live member boundary can claim updates for the batch in progress.
   * @case id=unclaimed-answer,desc=`member yields before its next step`,expect=`answer remains queued for the next turn`
   * @link docs/architecture.md#dispatch
   */
  takeUpdates(id: string) {
    const m = this.member(id)
    const batch = m.batchId
    if (!batch || !m.receivedAt || m.fault || !m.queue.length) return
    const updates = m.queue.filter((item) => item.updateFor === batch)
    if (!updates.length) return
    m.queue = m.queue.filter((item) => item.updateFor !== batch)
    m.trace = ancestry([m, ...updates])
    this.record({
      type: 'member.steered',
      role: id,
      batchId: batch,
      queueIds: updates.map((item) => item.id),
    })
    return { batch, messages: updates.map((item) => item.text) }
  }

  private enqueue(
    id: string,
    input: string,
    trigger: Trigger,
    delivery: Pick<Delivery, 'trace' | 'task' | 'updateFor'> = {},
  ) {
    const m = this.member(id)
    const queueId = randomUUID()
    const message = this.playbook.spec === '0.4' && 'postId' in trigger ? trigger.postId : undefined
    m.queue.push({ id: queueId, text: input, message, ...delivery })
    if (m.joinedAt && !m.running) this.store.save(this.roster())
    this.record({ type: 'member.queued', role: id, queueId, trigger })
    this.dirty = true
    this.reconcile()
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
        m.running = true
        void this.dispatch(m, m.queue.splice(0))
      }
      if (this.dirty && !this.busy) {
        this.dirty = false
        if (!this.questions.size && !this.pendingNotices.length)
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

  private async dispatch(m: Member, batch: Member['queue']) {
    m.trace = ancestry(m.unread?.size ? [m, ...batch] : batch)
    if (this.playbook.spec === '0.4') {
      m.unread ??= new Set()
      for (const item of batch) if (item.message) m.unread.add(item.message)
    }
    m.tasks = new Set(batch.flatMap((item) => (item.task ? [item.task] : [])))
    const id = m.id
    const input = batch.map((item) => item.text).join('\n')
    const batchId = randomUUID()
    m.batchId = batchId
    if (m.joinedAt) this.store.save(this.roster())
    this.record({
      type: 'member.dispatched',
      role: id,
      batchId,
      queueIds: batch.map((item) => item.id),
    })
    this.host.log('dispatch', id + ' batch=' + batchId)
    m.failure = undefined
    m.lastResult = undefined
    try {
      const text = await this.host.run(m.role, input, this.controller.signal, batchId, id)
      if (!this.closed) {
        m.lastResult = text
        m.heartbeat.lastActiveAt = new Date().toISOString()
        this.record(
          { type: 'member.completed', role: id, batchId, detail: text },
          m.heartbeat.lastActiveAt,
        )
      }
    } catch (error) {
      if (this.closed) return
      m.unread = undefined
      m.failure = String(error)
      m.heartbeat.lastActiveAt = new Date().toISOString()
      this.record(
        { type: 'member.failed', role: id, batchId, detail: m.failure },
        m.heartbeat.lastActiveAt,
      )
      this.host.log('failed', id + ' ' + m.failure)
      this.notice(`${id} failed: ${m.failure}. Inspect playbook_status before continuing.`)
    } finally {
      if (!m.unread?.size) m.trace = undefined
      m.tasks = undefined
      m.heartbeat.pending = false
      m.receivedAt = undefined
      m.progressAt = undefined
      m.batchId = undefined
      m.running = false
      if (!this.closed) {
        this.store.save(this.roster())
        this.host.log('settled', id)
        this.reconcile()
      }
    }
  }
  close(reason = 'exit') {
    if (this.closed) return
    this.record({ type: 'playbook.closed', reason })
    this.controller.abort()
    this.store.close()
  }
}
