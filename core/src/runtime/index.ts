import {
  activationEvent,
  type FaultReason,
  type Observation,
  type PlaybookEvent,
} from '../observation/events.js'
import { redactFreeText } from '../observation/store.js'
import { progressReminder } from './heartbeat.js'
import { MemberState, defineMember } from './member.js'
import type { RunnerRegistry } from './runner.js'
import { Reconciler } from './reconcile.js'
import type { MessageInput } from '../board/message.js'
import { PlaybookError } from '../errors.js'
import { BoardStore, type BoardOperation, type BoardScope } from '../board/store.js'
import { randomUUID } from 'node:crypto'
import { Board, memberState, type BoardMember } from '../board/index.js'
import { required, type Playbook } from '../loader/index.js'

export interface Host {
  runners: RunnerRegistry
  cwd?: string
  nativeModel?: string
  observe?(event: PlaybookEvent): void
  notify(input: string, kind?: 'heartbeat'): void

  log(event: string, detail: string): void
}

/**
 * @spec An activation binds one shared Board and owns one serial inbox per member. Hosts decide whether a stored member session can resume.
 * @case id=relay,desc=`review asks for a revision`,expect=`developer receives the queued hint from the Board`
 * @link docs/architecture.md
 */
export class PlaybookRun {
  readonly id = randomUUID()
  readonly board: Board

  private readonly reconciler: Reconciler
  private get members() {
    return this.reconciler.members
  }
  get busy() {
    return this.reconciler.busy
  }
  get mainReminderDue() {
    return this.reconciler.mainReminderDue
  }
  subscriptions(id: string) {
    return this.reconciler.subscriptions(id)
  }
  resolveLoop(id: string, action: 'resume' | 'stop') {
    this.reconciler.resolveLoop(id, action)
  }
  private readonly controller = new AbortController()
  private readonly main: MemberState
  private readonly store: BoardStore
  constructor(
    readonly playbook: Playbook,
    readonly goal: string,
    private host: Host,
    scope?: BoardScope,
  ) {
    required(goal, 'goal')
    const joinedAt = new Date().toISOString()

    this.main = new MemberState(defineMember(playbook.name, playbook.leader, 'main'))
    this.main.joinedAt = joinedAt
    this.main.heartbeat.lastActiveAt = joinedAt
    this.store = new BoardStore(scope, playbook.name, this.id)
    this.reconciler = new Reconciler(
      playbook,
      this.main,
      this.store,
      host,
      this.controller.signal,
      (event, time) => this.record(event, time),
      () => this.store.save(this.roster()),
    )
    this.board = new Board(
      playbook,
      this.store,
      (id) => this.role(id),
      () => this.roster(),
      this.reconciler,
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
            m.latestMessage = event.postId
            const task = event.input?.task
            if (task) m.current?.tasks.add(task)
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
            ? { ...event, batchId: m.current?.batchId }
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
          this.reconciler.notice(
            PlaybookError.goalQuota(this.board.maxGoals).message +
              ' This request is not on the Board yet.',
          )
        } else this.board.addGoal('main', goal)
      }
    } catch (error) {
      this.store.close()
      throw error
    }
    this.reconciler.start()
  }
  private operation(
    m: MemberState,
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
      member: m.member.id,
      role: m.role.id,
      identity: m.member.identity,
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

        if (!role) continue
        const restored = this.reconciler.restore(role, previous.name)
        if (!restored) continue
        member = restored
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
      else m.latestMessage = post.id
    }
    this.main.heartbeat.reviewedAt = time
    this.operation(this.main, 'members', saved.members.length ? 'resume' : 'join', undefined, time)
  }

  takeReminder(id: string) {
    const m = this.member(id)
    if (!m.current?.batchId || m.fault) return
    if (!m.heartbeat.pending) return
    m.heartbeat.pending = false
    m.heartbeat.deliveredAt = Date.now()
    return progressReminder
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
        id: m.member.id,
        identity: m.member.identity,
        name: m.member.name,
        role: m.role.id,
        state: memberState(m),
        joinedAt: m.joinedAt,
        lastWakeAt: m.lastWakeAt,
        ...m.heartbeat.times(),
      })
    }
    return roster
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
    const { latestProgress, latestMessage } = member
    return [
      'Fresh session for ' +
        id +
        '. Use read_goals and check prior effects before acting on current work.',
      ...[latestProgress, latestMessage]
        .filter(Boolean)
        .map((message) => 'read_msgs(' + JSON.stringify({ ids: [message] }) + ')'),
      input,
    ].join('\n')
  }
  private sessionTarget(m: MemberState, backend: string) {
    const { harness, model } = m.member.role.config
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
    const ref = this.store.sessions.get(m.member.identity)
    if (!ref || ref.backend !== backend) return
    const target = this.sessionTarget(m, backend)
    if (ref.harness === target.harness && ref.model === target.model && ref.cwd === target.cwd)
      return ref.id
  }

  bound(role: string, backend: string, session?: string) {
    const m = this.members.get(role)
    if (this.closed || !m) return
    const time = new Date().toISOString()
    const key = m.member.identity
    const prior = this.store.sessions.get(key)
    if (prior && (!session || this.previousSession(role, backend) !== session))
      this.reconciler.notice(
        role + ' started a fresh session. Check prior effects and supply missing context.',
      )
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
    const key = this.member(role).member.identity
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
      this.record({ type: 'leader.action', action, role, batchId: member.current?.batchId })
  }
  received(role: string) {
    const m = this.members.get(role)
    if (this.closed || !m?.current || m.fault || m.receivedAt) return
    m.current.receivedAt = new Date().toISOString()
    if (!m.joinedAt) {
      m.joinedAt = m.receivedAt
      this.operation(m, 'members', 'join', undefined, m.receivedAt)
    }
    m.lastWakeAt = m.receivedAt
    m.heartbeat.lastActiveAt = m.receivedAt
    this.operation(m, 'members', 'wake', undefined, m.receivedAt)
    this.record({ type: 'member.received', role, batchId: m.current?.batchId }, m.receivedAt)
  }

  progress(id: string, batchId: string | undefined, text?: string) {
    const member = this.member(id)
    if (member === this.main) {
      if (batchId !== undefined) throw new Error('Main member has no dispatched batch')
      return this.board.report(id, required(text, 'text'))
    }
    return this.report(
      member,
      batchId,
      text === undefined ? undefined : { kind: 'progress', content: text },
    )
  }
  private report(m: MemberState, batchId: string | undefined, input?: MessageInput) {
    if (!batchId || m.fault || m.current?.batchId !== batchId || !m.receivedAt)
      throw new Error('Progress requires the current received batch')
    const post = input ? this.board.publish(m.member.id, input, m.activeTask) : undefined
    m.current.progressAt = post?.createdAt ?? new Date().toISOString()
    m.heartbeat.lastActiveAt = m.current.progressAt
    if (!post) this.store.save(this.roster())
    this.record({ type: 'member.progress', role: m.member.id, batchId }, m.current.progressAt)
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
    m.fault = { id: faultId, reason, batchId: m.current?.batchId }
    this.store.save(this.roster())
    this.record({ type: 'member.faulted', role, faultId, reason, batchId: m.current?.batchId })
    this.host.log('member fault', role + ' ' + reason)
    // A rejected turn delivers the failure notice at settlement.
    if (!m.running)
      this.reconciler.notice(role + ' ' + reason + '. Inspect playbook_status before recovery.')
  }
  recover(role: string, faultId: string) {
    const m = this.member(role)
    if (!m.fault || m.fault.id !== faultId || m.running)
      throw new Error('Recovery requires the current settled member fault')
    m.fault = undefined
    this.store.save(this.roster())
    this.record({ type: 'member.recovered', role, faultId })
    this.host.log('member recovered', role)
    this.reconciler.recovered(m)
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
    return this.member(id).role
  }

  /**
   * @spec Main may explicitly cover a role when delegation is unavailable. Record the reason and preserve the Main identity.
   * @link docs/architecture.md#from-an-inbox-to-a-turn
   * @case id=restore-leader,desc=`switch back to leader`,expect=`guidance reflects the Leader role`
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
    this.main.covering = role === this.playbook.leader ? undefined : role
    this.operation(this.main, 'members', 'cover', detail, time)
    this.record({ type: 'main.cover', ...detail }, time)
    this.host.log('leader role', roleId)
    return role
  }

  /** @spec Resolve the complete address list before reserving any slots. A message is shared even with no receivers.
   * @case id=fanout,desc=one receiver also watches the topic,expect=one delivery
   * @link docs/architecture.md#board-contract
   */
  sendMessage(id: string, input: MessageInput) {
    const sender = this.member(id)
    if (input.kind === 'progress' && sender !== this.main)
      return this.report(sender, sender.current?.batchId, input)!
    return this.board.publish(id, input, sender.activeTask)
  }
  readMessage(id: string, message: string) {
    return this.board.read(id, message)
  }

  status() {
    return {
      playbook: this.playbook.name,
      activation: this.id,
      goal: this.goal,
      maxGoals: this.board.maxGoals,
      maxMembers: this.playbook.config.maxMembers,
      covering: this.reconciler.covering?.id,

      loops: this.reconciler.pendingLoops(),
      members: Array.from(this.members, ([id, m]) => ({
        id,
        identity: m.member.identity,
        name: m.member.name,
        role: m.role.id,
        config: { ...m.role.config },
        state: memberState(m),
        running: m.running,
        batchId: m.current?.batchId,
        receivedAt: m.receivedAt,
        progressAt: m.current?.progressAt,
        ...m.heartbeat.times(),
        fault: m.fault && { ...m.fault },
        queued: m.queue.length,
        lastResult: m.lastResult,
        failure: m.failure,
      })),
    }
  }

  close(reason = 'exit') {
    if (this.closed) return
    this.record({ type: 'playbook.closed', reason })
    this.controller.abort()
    this.store.close()
  }
}
