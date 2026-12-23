import { activationEvent, type Observation, type PlaybookEvent } from '../observation/events.js'
import type { Controller } from './controller.js'
import type { ClientRegistry, MainClient } from './client.js'
import { MemberManager, Roster } from './manager.js'
import type { MessageInput } from '../board/message.js'
import { PlaybookError } from '../errors.js'
import { BoardStore, type BoardOperation, type BoardScope } from '../board/store.js'
import { randomUUID } from 'node:crypto'
import { Board } from '../board/index.js'
import { required, type Playbook } from '../loader/index.js'

export interface Host {
  clients: ClientRegistry
  cwd?: string
  nativeModel?: string
  observe?(event: PlaybookEvent): void
  main: MainClient

  log(event: string, detail: string): void
}

/**
 * @spec An activation binds one shared Board and owns one serial inbox per member. Hosts decide whether a stored member session can resume.
 * @case id=relay,desc=`review asks for a revision`,expect=`developer receives the complete message from the Board`
 * @link docs/architecture.md
 */
export class BoardBinding {
  readonly id = randomUUID()
  readonly board: Board

  private readonly roster: Roster
  private get main() {
    return this.roster.main
  }
  get goal() {
    return this.board.currentGoal
  }
  get busy() {
    return this.roster.busy
  }
  alert(text: string) {
    this.roster.notice(text)
  }
  get mainReminderDue() {
    return this.roster.mainReminderDue
  }
  subscriptions(id: string) {
    return this.roster.subscriptions(id)
  }
  private readonly store: BoardStore
  constructor(
    readonly playbook: Playbook,
    goal: string | undefined,
    private host: Host,
    scope?: BoardScope,
    directory = new MemberManager(),
  ) {
    if (goal !== undefined) required(goal, 'goal')
    const joinedAt = new Date().toISOString()

    this.store = new BoardStore(scope, playbook.name, this.id)
    directory.register(playbook)
    this.roster = new Roster(
      directory,
      playbook,
      joinedAt,
      this.store,
      host,
      (event, time) => this.record(event, time),
      () => this.store.save(this.roster.list()),
      (m, action, time) => this.operation(m, 'members', action, undefined, time),
    )
    this.board = new Board(
      playbook,
      this.store,
      (id) => this.role(id),
      () => this.roster.list(),
      this.roster,
      (event, time = new Date().toISOString(), detail) => {
        const m = this.roster.get(event.role)
        m.onBoard(event, time)
        switch (event.type) {
          case 'board.goal_added':
            this.operation(
              m,
              'goals',
              'add',
              { playbook: this.playbook.name, text: event.input, createdAt: time },
              time,
            )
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
      if (goal !== undefined && !saved?.goals.some((g) => g.text === goal)) {
        if (saved && saved.goals.length >= this.board.maxGoals) {
          this.roster.notice(
            PlaybookError.goalQuota(this.board.maxGoals).message +
              ' This request is not on the Board yet.',
          )
        } else this.board.addGoal('main', goal)
      }
    } catch (error) {
      void this.roster.close()
      this.store.close()
      throw error
    }
    this.roster.start()
  }
  private operation(
    m: Controller,
    zone: BoardOperation['zone'],
    action: string,
    detail?: unknown,
    time = new Date().toISOString(),
  ) {
    this.store.save(this.roster.list(), {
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
    this.roster.restore(saved, time)
    this.operation(this.main, 'members', saved.members.length ? 'resume' : 'join', undefined, time)
  }

  takeReminder(id: string) {
    return this.roster.get(id).takeReminder()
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
    return this.roster.get(id).newSessionPrompt(input)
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
    if (this.store.belongsToAnotherBoard(backend, session)) return false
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
    const m = this.roster.get(id)
    if (!m.joined) return
    const ref = this.store.sessions.get(m.member.metadata.identity)
    if (!ref || ref.backend !== backend) return
    const target = this.sessionTarget(m, backend)
    if (ref.harness === target.harness && ref.model === target.model && ref.cwd === target.cwd)
      return ref.id
  }

  bound(role: string, backend: string, session?: string) {
    const m = this.roster.find(role)
    if (this.closed || !m) return
    const time = new Date().toISOString()
    const key = m.member.metadata.identity
    const prior = this.store.sessions.get(key)
    if (prior && (!session || this.previousSession(role, backend) !== session))
      this.roster.notice(
        role + ' started a fresh session. Check prior effects and supply missing context.',
      )
    if (session) this.store.sessions.set(key, { id: session, ...this.sessionTarget(m, backend) })
    else this.store.sessions.delete(key)
    if (!m.join(time)) this.store.save(this.roster.list())
    this.record({ type: 'member.bound', role, backend, session }, time)
  }
  released(role: string, session: string) {
    if (this.closed || !this.roster.find(role)) return
    const key = this.roster.get(role).member.metadata.identity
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
    const member = this.roster.find(role)
    if (!this.closed && member)
      this.record({ type: 'leader.action', action, role, batchId: member.batchId })
  }
  received(role: string, batchId?: string) {
    if (!this.closed) this.roster.find(role)?.received(batchId)
  }
  progress(id: string, batchId: string | undefined, text?: string) {
    const member = this.roster.get(id)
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
  get closed() {
    return this.roster.closed
  }
  role(id: string) {
    return this.roster.get(id).role
  }

  /** @spec Resolve the complete address list before reserving any slots. A message is shared even with no receivers.
   * @case id=fanout,desc=one receiver also watches the topic,expect=one delivery
   * @link docs/architecture.md#board-contract
   */
  sendMessage(id: string, input: MessageInput) {
    const sender = this.roster.get(id)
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
      roles: this.roster.roles(),
      members: this.roster.diagnostics(),
    }
  }

  readMembers(id: string) {
    if (id === 'main') {
      this.board.reviewMembers(id)
      return this.status()
    }
    return {
      roles: this.roster.roles(),
      maxMembers: this.playbook.config.maxMembers,
      members: this.board.members(id),
    }
  }

  private closing?: Promise<void>
  close(reason = 'exit') {
    if (this.closing) return this.closing
    this.record({ type: 'playbook.closed', reason })
    this.closing = this.roster.close()
    this.store.close()
    return this.closing
  }
}
