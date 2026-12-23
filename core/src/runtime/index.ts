import {
  activationEvent,
  type FaultReason,
  type Observation,
  type PlaybookEvent,
} from '../observation/events.js'
import { redactFreeText } from '../observation/store.js'
import type { Controller } from './controller.js'
import type { RunnerRegistry } from './runner.js'
import { MemberManager } from './manager.js'
import type { MessageInput } from '../board/message.js'
import { PlaybookError } from '../errors.js'
import { BoardStore, type BoardOperation, type BoardScope } from '../board/store.js'
import { randomUUID } from 'node:crypto'
import { Board } from '../board/index.js'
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

  private readonly manager: MemberManager
  private get main() {
    return this.manager.main
  }
  get busy() {
    return this.manager.busy
  }
  get mainReminderDue() {
    return this.manager.mainReminderDue
  }
  subscriptions(id: string) {
    return this.manager.subscriptions(id)
  }
  resolveLoop(id: string, action: 'resume' | 'stop') {
    this.manager.resolveLoop(id, action)
  }
  private readonly store: BoardStore
  constructor(
    readonly playbook: Playbook,
    readonly goal: string,
    private host: Host,
    scope?: BoardScope,
  ) {
    required(goal, 'goal')
    const joinedAt = new Date().toISOString()

    this.store = new BoardStore(scope, playbook.name, this.id)
    this.manager = new MemberManager(
      playbook,
      joinedAt,
      this.store,
      host,
      (event, time) => this.record(event, time),
      () => this.store.save(this.manager.list()),
      (m, action, time) => this.operation(m, 'members', action, undefined, time),
    )
    this.board = new Board(
      playbook,
      this.store,
      (id) => this.role(id),
      () => this.manager.list(),
      this.manager,
      (event, time = new Date().toISOString(), detail) => {
        const m = this.manager.get(event.role)
        m.onBoard(event, time)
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
          this.manager.notice(
            PlaybookError.goalQuota(this.board.maxGoals).message +
              ' This request is not on the Board yet.',
          )
        } else this.board.addGoal('main', goal)
      }
    } catch (error) {
      this.store.close()
      throw error
    }
    this.manager.start()
  }
  private operation(
    m: Controller,
    zone: BoardOperation['zone'],
    action: string,
    detail?: unknown,
    time = new Date().toISOString(),
  ) {
    this.store.save(this.manager.list(), {
      time,
      activationId: this.id,
      zone,
      action,
      member: m.id,
      role: m.role.id,
      identity: m.member.metadata.identity,
      detail,
    })
  }

  /** @spec Restore shared evidence and identities. Bindings, work queues and capabilities belong to the new activation.
   * @link docs/architecture.md#board-contract
   */
  private resume(saved: NonNullable<ReturnType<BoardStore['restore']>>, time: string) {
    this.board.restore(saved)
    this.manager.restore(saved, time)
    this.operation(this.main, 'members', saved.members.length ? 'resume' : 'join', undefined, time)
  }

  takeReminder(id: string) {
    return this.manager.get(id).takeReminder()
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
    return this.manager.get(id).newSessionPrompt(input)
  }
  private sessionTarget(m: Controller, backend: string) {
    const { harness, model } = m.member.spec.role.config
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
    const m = this.manager.get(id)
    if (!m.joined) return
    const ref = this.store.sessions.get(m.member.metadata.identity)
    if (!ref || ref.backend !== backend) return
    const target = this.sessionTarget(m, backend)
    if (ref.harness === target.harness && ref.model === target.model && ref.cwd === target.cwd)
      return ref.id
  }

  bound(role: string, backend: string, session?: string) {
    const m = this.manager.find(role)
    if (this.closed || !m) return
    const time = new Date().toISOString()
    const key = m.member.metadata.identity
    const prior = this.store.sessions.get(key)
    if (prior && (!session || this.previousSession(role, backend) !== session))
      this.manager.notice(
        role + ' started a fresh session. Check prior effects and supply missing context.',
      )
    if (session) this.store.sessions.set(key, { id: session, ...this.sessionTarget(m, backend) })
    else this.store.sessions.delete(key)
    if (!m.join(time)) this.store.save(this.manager.list())
    this.record({ type: 'member.bound', role, backend, session }, time)
  }
  released(role: string, session: string) {
    if (this.closed || !this.manager.find(role)) return
    const key = this.manager.get(role).member.metadata.identity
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
    const member = this.manager.find(role)
    if (!this.closed && member)
      this.record({ type: 'leader.action', action, role, batchId: member.batchId })
  }
  received(role: string, batchId?: string) {
    if (!this.closed) this.manager.find(role)?.received(batchId)
  }
  progress(id: string, batchId: string | undefined, text?: string) {
    const member = this.manager.get(id)
    if (member === this.main) {
      if (batchId !== undefined) throw new Error('Main member has no dispatched batch')
      return this.board.report(id, required(text, 'text'))
    }
    return member.report(
      this.board,
      batchId,
      text === undefined ? undefined : { kind: 'progress', content: text },
    )
  }
  fault(role: string, reason: FaultReason) {
    this.manager.get(role).failBinding(reason)
  }
  recover(role: string, faultId: string) {
    this.manager.get(role).recover(faultId)
  }
  get closed() {
    return this.manager.closed
  }
  role(id: string) {
    return this.manager.get(id).role
  }

  /**
   * @spec Main may explicitly cover a role when delegation is unavailable. Record the reason and preserve the Main identity.
   * @link docs/architecture.md#from-an-inbox-to-a-turn
   * @case id=restore-leader,desc=`switch back to leader`,expect=`guidance reflects the Leader role`
   */
  cover(roleId: string, reason?: string) {
    const main = this.manager.get('main')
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
    main.cover(role === this.playbook.leader ? undefined : role)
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
    const sender = this.manager.get(id)
    if (input.kind === 'progress' && sender !== this.main)
      return sender.report(this.board, sender.batchId, input)!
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
      covering: this.manager.covering?.id,

      loops: this.manager.pendingLoops(),
      roles: this.manager.roles(),
      members: this.manager.diagnostics(),
    }
  }

  readMembers(id: string) {
    if (id === 'main') {
      this.board.reviewMembers(id)
      return this.status()
    }
    return {
      roles: this.manager.roles(),
      maxMembers: this.playbook.config.maxMembers,
      members: this.board.members(id),
    }
  }

  close(reason = 'exit') {
    if (this.closed) return
    this.record({ type: 'playbook.closed', reason })
    this.manager.close()
    this.store.close()
  }
}
