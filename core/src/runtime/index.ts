import {
  activationEvent,
  type FaultReason,
  type Observation,
  type TeamEvent,
  type Trigger,
} from '../observation/events.js'
import { TeamError } from '../errors.js'
import { randomUUID } from 'node:crypto'
import { TeamBoard, memberState, type BoardMember } from '../board/index.js'
import { required, type Team, type Role } from '../loader/index.js'

/** One invocation covers a batch through the end of its work, not just admission. */
export interface Host {
  run(role: Role, input: string, signal: AbortSignal, batchId: string, memberId: string): Promise<string>
  observe?(event: TeamEvent): void
  notify(input: string): void
  log(event: string, detail: string): void
}

export function delegationDisabled(team: Team, role: Role) {
  return role !== team.leader && (team.config.maxMembers === 0 || role.config.maxMembers === 0)
}

interface Question {
  member: string
  question: string
}
interface Member {
  id: string
  name: string
  role: Role
  queue: { id: string; text: string }[]
  batchId?: string
  fault?: { id: string; reason: FaultReason; batchId?: string }
  joinedAt?: string
  lastWakeAt?: string
  receivedAt?: string
  progressAt?: string
  running: boolean
  lastResult?: string
  failure?: string
}

/**
 * @spec One activation owns one board and one serial inbox per member. Only the host maps members to sessions.
 * @case id=relay,desc=`review asks for a revision`,expect=`developer wakes without a Leader turn`
 * @link docs/architecture.md
 */
export class TeamRun {
  readonly id = randomUUID()
  readonly board: TeamBoard
  private readonly members = new Map<string, Member>()
  private readonly assigned = new Map<Role, string[]>()
  private readonly questions = new Map<string, Question>()
  private readonly controller = new AbortController()
  private covering?: Role
  private budget: number
  private paused = false
  private dirty = false
  private scheduled = false
  private pendingNotices: string[] = []

  constructor(
    readonly team: Team,
    readonly goal: string,
    private host: Host,
    limit = 32,
  ) {
    required(goal, 'goal')
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid dispatch budget')
    this.budget = limit
    this.board = new TeamBoard(
      team,
      this.controller.signal,
      (id) => this.role(id),
      () => this.roster(),
      (role) => {
        if (role === team.leader) return 'leader'
        const first = this.assigned.get(role)?.[0]
        if (first) return first
        if (role === this.covering || delegationDisabled(team, role)) return 'leader'
      },
      (missing) => {
        // Leave allocation to the Leader when only some new subscribers would fit.
        if (missing.length > this.freeSlots()) return
        for (const role of missing) this.reserve(role, role.id)
      },
      (id, post, roles) => {
        const author = post.asRole ? `leader as ${post.asRole}` : post.by
        const hint = `${author} published ${post.topic}. Read it via board_read(id="${post.id}").`
        if (id === 'leader') {
          const blocked = roles.filter((role) => role !== 'leader' && role !== this.covering?.id)
          const reason = blocked.length ? ' ' + this.quota(blocked) : ''
          this.notice(`${hint} Matching roles: ${roles.join(', ')}.${reason}`)
        } else
          this.enqueue(id, hint, {
            kind: 'subscription',
            postId: post.id,
            by: post.by,
            topic: post.topic,
          })
      },
      (event, time) =>
        this.record(
          event.type === 'board.goal_added' || event.type === 'board.goal_completed'
            ? event
            : { ...event, batchId: this.members.get(event.role)?.batchId },
          time,
        ),
    )
    if (host.observe) this.record(activationEvent(team, limit))
    this.board.addGoal('leader', goal)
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
        name: m.name,
        role: m.role.id,
        state: memberState(m),
        joinedAt: m.joinedAt,
        lastWakeAt: m.lastWakeAt,
      })
    }
    return roster
  }
  private freeSlots() {
    return (this.team.config.maxMembers ?? Infinity) - this.members.size
  }
  private teamLimit() {
    const max = this.team.config.maxMembers
    return max === undefined ? undefined : { max, used: this.members.size }
  }
  private quota(roles: string[]) {
    const disabled = roles.filter((id) => this.team.roles.get(id)?.config.maxMembers === 0)
    return TeamError.memberQuota(roles.join(', '), {
      role: disabled.length ? { id: disabled.join(', '), max: 0 } : undefined,
      team: roles.length > disabled.length ? this.teamLimit() : undefined,
    }).message
  }
  /**
   * @spec The first assignment owns subscriptions. Queued, idle and faulted members retain their slots for this activation.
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
      throw TeamError.memberQuota(
        id,
        {
          role: roleFull ? { id: role.id, max: maxMembers } : undefined,
          team: !this.freeSlots() ? this.teamLimit() : undefined,
        },
        assigned,
      )
    assigned.push(id)
    this.assigned.set(role, assigned)
    this.members.set(id, { id, name, role, queue: [], running: false })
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
  bound(role: string, backend: string, session?: string) {
    const m = this.members.get(role)
    if (this.closed || !m) return
    const time = new Date().toISOString()
    m.joinedAt ??= time
    this.record({ type: 'member.bound', role, backend, session }, time)
  }
  userInput() {
    if (
      !this.closed &&
      (this.questions.size || [...this.members.values()].some((m) => m.running || m.queue.length))
    )
      this.record({ type: 'user.input' })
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
    m.joinedAt ??= m.receivedAt
    m.lastWakeAt = m.receivedAt
    this.record({ type: 'member.received', role, batchId: m.batchId }, m.receivedAt)
  }
  progress(role: string, batchId: string) {
    const m = this.member(role)
    if (m.fault || m.batchId !== batchId || !m.receivedAt)
      throw new Error('Progress requires the current received batch')
    m.progressAt = new Date().toISOString()
    this.record({ type: 'member.progress', role, batchId })
  }

  /**
   * @spec The host revokes the binding and rejects any active turn. Freeze only future dispatches for this member.
   * @case id=lost-turn,desc=`a second input is queued during a lost turn`,expect=`only the second input runs after recovery`
   * @link docs/sessions.md#recovering-one-member
   */
  fault(role: string, reason: FaultReason) {
    const m = this.member(role)
    if (m.fault) return
    const faultId = randomUUID()
    m.fault = { id: faultId, reason, batchId: m.batchId }
    this.record({ type: 'member.faulted', role, faultId, reason, batchId: m.batchId })
    this.host.log('member fault', role + ' ' + reason)
    // A rejected turn delivers the failure notice at settlement.
    if (!m.running) this.notice(role + ' ' + reason + '. Inspect team_status before recovery.')
  }
  recover(role: string, faultId: string) {
    const m = this.member(role)
    if (!m.fault || m.fault.id !== faultId || m.running)
      throw new Error('Recovery requires the current settled member fault')
    m.fault = undefined
    if (m.queue.length) this.dirty = true
    this.record({ type: 'member.recovered', role, faultId })
    this.host.log('member recovered', role)
    this.schedule()
  }
  get busy() {
    return [...this.members.values()].some(
      (m) => m.running || (!m.fault && !this.paused && m.queue.length),
    )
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
    if (!member) throw TeamError.unknownMember(id)
    return member
  }
  role(id: string) {
    this.open()
    return id === 'leader' ? (this.covering ?? this.team.leader) : this.member(id).role
  }

  /**
   * @spec Only an explicit Leader switch selects a covered role's writers. Receiving a post never changes the selection.
   * @case id=restore-leader,desc=`switch back to leader`,expect=`covered tools are no longer available`
   */
  cover(roleId: string) {
    this.open()
    const role = roleId === 'leader' ? this.team.leader : this.team.roles.get(roleId)
    if (!role) throw TeamError.unknownRole(roleId)
    this.covering = role === this.team.leader ? undefined : role
    this.host.log('leader role', roleId)
    return role
  }

  delegate(roleId: string, task: string, name: string) {
    this.open()
    if (this.paused) throw TeamError.dispatchBudget()
    const role = this.team.roles.get(roleId)
    if (!role) throw TeamError.unknownRole(roleId)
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
    this.member(id)
    const key = randomUUID()
    this.questions.set(key, { member: id, question: required(question, 'question') })
    this.record({ type: 'question.raised', questionId: key, role: id, detail: question })
    this.notice(
      `${id} asks [${key}]: ${question}\nResolve it or ask the user, then call team_answer with this ID.`,
    )
    return key
  }
  answer(key: string, text: string) {
    this.open()
    if (this.paused) throw TeamError.dispatchBudget()
    const pending = this.questions.get(key)
    if (!pending) throw new Error('Unknown or already answered question')
    required(text, 'answer')
    this.record({ type: 'question.answered', questionId: key, role: pending.member, detail: text })
    this.enqueue(pending.member, `Leader answer to "${pending.question}": ${text}`, {
      kind: 'answer',
      questionId: key,
    })
    this.questions.delete(key)
  }

  status() {
    return {
      team: this.team.name,
      activation: this.id,
      goal: this.goal,
      maxGoals: this.board.maxGoals,
      maxMembers: this.team.config.maxMembers,
      covering: this.covering?.id,

      remaining: this.budget,
      paused: this.paused,
      questions: Object.fromEntries(this.questions),
      members: Array.from(this.members, ([id, m]) => ({
        id,
        name: m.name,
        role: m.role.id,
        config: { ...m.role.config },
        state: memberState(m),
        running: m.running,
        batchId: m.batchId,
        receivedAt: m.receivedAt,
        progressAt: m.progressAt,
        fault: m.fault && { ...m.fault },
        queued: m.queue.length,
        lastResult: m.lastResult,
        failure: m.failure,
      })),
    }
  }

  private notice(text: string) {
    this.pendingNotices.push(text)
    this.schedule()
  }
  private enqueue(id: string, input: string, trigger: Trigger) {
    const m = this.member(id)

    const queueId = randomUUID()
    m.queue.push({ id: queueId, text: input })
    this.record({ type: 'member.queued', role: id, queueId, trigger })
    this.dirty = true
    this.schedule()
  }
  private schedule() {
    if (this.scheduled || this.closed) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.closed) return
      for (const m of this.members.values()) {
        if (m.fault || m.running || !m.queue.length || this.paused) continue
        if (this.budget === 0) {
          this.paused = true
          this.record({
            type: 'budget.exhausted',
            pending: [...this.members.values()]
              .filter((x) => x.queue.length)
              .map((x) => ({ role: x.id, queued: x.queue.length })),
          })
          this.pendingNotices.push(TeamError.dispatchBudget().message)
          break
        }
        this.budget--
        m.running = true
        void this.dispatch(m, m.queue.splice(0))
      }
      if (this.dirty && !this.paused && !this.busy) {
        this.dirty = false
        if (!this.questions.size && !this.pendingNotices.length)
          this.pendingNotices.push(
            [...this.members.values()].some((m) => m.fault)
              ? 'No runnable work remains. Inspect faulted members in team_status before recovery.'
              : 'All members are idle. Check team_status and the available evidence against the goal. Continue, ask for a decision, report a blocker or deliver.',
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
    const id = m.id
    const input = batch.map((item) => item.text).join('\n')
    const batchId = randomUUID()
    m.batchId = batchId
    this.record({
      type: 'member.dispatched',
      role: id,
      batchId,
      queueIds: batch.map((item) => item.id),
      remaining: this.budget,
    })
    this.host.log('dispatch', `${id}, remaining=${this.budget}`)
    m.failure = undefined
    m.lastResult = undefined
    try {
      const text = await this.host.run(m.role, input, this.controller.signal, batchId, id)
      if (!this.closed) {
        m.lastResult = text
        this.record({ type: 'member.completed', role: id, batchId, detail: text })
      }
    } catch (error) {
      if (this.closed) return
      m.failure = String(error)
      this.record({ type: 'member.failed', role: id, batchId, detail: m.failure })
      this.host.log('failed', id + ' ' + m.failure)
      this.notice(`${id} failed: ${m.failure}. Inspect team_status before continuing.`)
    } finally {
      m.receivedAt = undefined
      m.progressAt = undefined
      m.batchId = undefined
      m.running = false
      if (!this.closed) {
        this.host.log('settled', id)
        this.schedule()
      }
    }
  }
  close(reason = 'exit') {
    if (this.closed) return
    this.record({ type: 'team.closed', reason })
    this.controller.abort()
  }
}
