import { activationEvent, type Observation, type PlaybookEvent } from '../observation/events.js'
import type { MemberController } from './controllers/member/index.js'
import type { ClientRegistry, MainClient } from './client.js'
import { BoardManager } from './board-manager.js'
import { BoardControllers } from './controllers/board/index.js'
import { MemberManager, Roster } from './manager.js'
import type { MessageInput } from '../board/message.js'
import { PlaybookError } from '../errors.js'
import { BoardStore, type BoardOperation, type BoardScope } from '../board/store.js'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { Board } from '../board/index.js'
import { required, type Playbook } from '../loader/index.js'

import type { ResolvedHarness } from '../harnesses.js'

export interface Host {
  harnesses?: ReadonlyMap<string, ResolvedHarness>
  codexHomeId?: string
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
 * @link docs/board.md#定义与作用域
 */
export class BoardBinding {
  readonly id = randomUUID()
  readonly board: Board

  private readonly roster: Roster
  private readonly controllers: BoardControllers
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
    private readonly boards = new BoardManager(),
  ) {
    if (goal !== undefined) required(goal, 'goal')
    const joinedAt = new Date().toISOString()

    this.store = new BoardStore(scope, playbook.name, this.id)
    this.controllers = new BoardControllers(
      boards.controllers(),
      (published, rosterChanges) => ({
        rosterChanges,
        watched: (topic) => this.roster.watched(topic),
        name: playbook.name,
        goals: this.board.goalSnapshot(),
        members: this.roster.observations(),
        messages: {
          published,
          list: (options) => this.store.list(options),
          read: (id) => this.store.read(id),
        },
      }),
      ({ sender, topic, content }) => {
        if (topic) this.board.publishSystem(sender, topic, content)
      },
      (id, now) => this.roster.get(id).markSilent(now),
      (envelope, receiver) => this.roster.system(envelope, receiver),
      (event) => this.record(event),
      (event, detail) => host.log(event, playbook.name + ' ' + detail),
    )
    directory.register(playbook)
    this.roster = new Roster(
      directory,
      playbook,
      joinedAt,
      this.store,
      host,
      this.controllers,
      (event, time) => this.record(event, time),
      () => this.store.save(this.roster.list()),
      (m, action, time, detail) => this.operation(m, 'members', action, detail, time),
    )
    this.board = new Board(
      playbook,
      this.store,
      (id) => this.role(id),
      () => this.roster.list(),
      this.roster,
      (event, time = new Date().toISOString(), detail) => {
        if (event.type === 'board.published' && event.role.startsWith('system:')) {
          this.store.save(this.roster.list(), {
            time,
            activationId: this.id,
            zone: 'messages',
            action: 'publish',
            member: event.role,
            role: event.role,
            identity: event.role,
            detail,
          })
        } else {
          const m = this.roster.get(event.role)
          m.onBoard(event, time)
          switch (event.type) {
            case 'board.goal_added':
            case 'board.goal_updated':
            case 'board.goal_completed': {
              const action = {
                'board.goal_added': 'add',
                'board.goal_updated': 'update',
                'board.goal_completed': 'complete',
              }[event.type]
              this.operation(m, 'goals', action, detail, time)
              this.roster.expireIdle()
              this.controllers.change('goal.changed')
              break
            }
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
        }
        if (event.type === 'board.published' && event.input) {
          this.controllers.change('message.published', {
            message: event.input,
            subscribers: Object.freeze([...event.subscribers]),
          })
        }
        this.record(event, time)
      },
    )
    try {
      const saved = this.store.restore()
      if (host.observe) this.record(activationEvent(playbook, host.codexHomeId), joinedAt)
      if (saved) this.resume(saved, joinedAt)
      if (goal !== undefined && !saved?.goals.some((g) => g.text === goal)) {
        if (saved && saved.goals.length >= this.board.maxGoals) {
          this.roster.notice(
            PlaybookError.goalQuota(this.board.maxGoals).message +
              ' This request is not on the Board yet.',
          )
        } else this.board.upsertGoal('main', goal)
      }
    } catch (error) {
      this.controllers.close()
      void this.roster.close()
      this.store.close()
      throw error
    }
    boards.add(this)
  }
  tick() {
    if (this.closed) return
    try {
      this.roster.reconcileProbes(Date.now())
      this.controllers.tick()
    } catch (error) {
      this.host.log('board tick failed', this.playbook.name + ' ' + String(error))
    }
  }
  private operation(
    m: MemberController,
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
   * @link docs/board.md#持久化与恢复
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
   * @link docs/harness.md#绑定上下文与工具
   */
  newSessionPrompt(id: string, input: string) {
    return this.roster.get(id).newSessionPrompt(input)
  }
  private sessionTarget(m: MemberController, backend: string) {
    const { harness, models } = m.member.spec.role.config
    const resolved = this.host.harnesses?.get(m.role.id)
    return {
      backend,
      harness: resolved?.name ?? (harness && harness !== 'native' ? harness : backend),
      harnessType: resolved?.type ?? backend,
      fingerprint: resolved?.fingerprint,
      models:
        models ?? (backend !== 'acp' && this.host.nativeModel ? [this.host.nativeModel] : undefined),
      cwd: this.host.cwd,
    }
  }

  /** A resumed thread must belong to the same Board and member. */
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
   * @link docs/harness.md#会话恢复
   */
  previousSession(id: string, backend: string) {
    const m = this.roster.get(id)
    if (!m.joined) return
    const ref = this.store.sessions.get(m.member.metadata.identity)
    if (!ref || ref.backend !== backend) return
    const target = this.sessionTarget(m, backend)
    if (
      ref.harness === target.harness &&
      ref.harnessType === target.harnessType &&
      ref.fingerprint === target.fingerprint &&
      isDeepStrictEqual(ref.models, target.models) &&
      ref.cwd === target.cwd
    )
      return ref.id
  }

  bound(role: string, backend: string, session?: string, model?: string) {
    const m = this.roster.find(role)
    if (this.closed || !m) return
    const time = new Date().toISOString()
    const key = m.member.metadata.identity
    const prior = this.store.sessions.get(key)
    if (prior && (!session || this.previousSession(role, backend) !== session))
      this.roster.notice(
        role + ' started a fresh session. Check prior effects and supply missing context.',
      )
    const target = this.sessionTarget(m, backend)
    const binding = { harness: target.harness, harnessType: target.harnessType, backend, model }
    m.bind(binding)
    if (session) this.store.sessions.set(key, { id: session, ...target })
    else this.store.sessions.delete(key)
    if (!m.join(time)) this.store.save(this.roster.list())
    this.record(
      {
        type: 'member.bound',
        role,
        ...binding,
        session,
        codexHomeId: this.host.harnesses?.get(m.role.id)?.codexHomeId,
      },
      time,
    )
    this.host.log(
      'member bound',
      role + ' harness=' + binding.harness + ' type=' + binding.harnessType + ' backend=' + backend,
    )
  }
  released(role: string, session: string) {
    if (this.closed || !this.roster.find(role)) return
    const key = this.roster.get(role).member.metadata.identity
    if (this.store.sessions.get(key)?.id !== session) return
    // Releasing a live binding frees a slot. Keep the session ID until a successor binds.
    this.roster.get(role).bind()
    this.store.save(this.roster.list())
    this.record({ type: 'member.released', role, session })
    this.host.log('member released', role + ' session=' + session)
  }
  /**
   * @spec Observe the root conversation for the lifetime of the activation, including idle gaps.
   * @case id=idle-followup,desc=Human asks to continue after work drains,expect=Local observation without a Board post or a wakeup
   * @link docs/observation.md#leader-与人类输入
   */
  userInput(input?: string) {
    if (!this.closed) this.record({ type: 'user.input', input })
  }
  get closed() {
    return this.roster.closed
  }
  role(id: string) {
    return this.roster.get(id).role
  }

  /** @spec Resolve the complete address list before reserving any slots. A message is shared even with no receivers.
   * @case id=fanout,desc=one receiver also watches the topic,expect=one delivery
   * @link docs/board.md#消息路由
   */
  sendMessage(id: string, input: MessageInput) {
    const sender = this.roster.get(id)
    if (input.kind === 'progress' && sender !== this.main && sender.member.status.phase !== 'running')
      throw new Error('Progress requires a busy member')
    return this.board.publish(id, input, sender.activeTask)
  }
  removeMember(actor: string, member: string, force = false) {
    if (actor !== 'main') throw new Error('Only the Leader can remove members')
    return this.roster.remove(member, force, this.id)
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
    this.boards.remove(this)
    this.controllers.close()
    this.closing = this.roster.close()
    this.record({ type: 'playbook.closed', reason })
    this.store.close()
    return this.closing
  }
}
