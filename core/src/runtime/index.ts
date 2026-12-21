import {
  activationEvent,
  type Observation,
  type TeamEvent,
  type Trigger,
} from '../observation/events.js'
import { randomUUID } from 'node:crypto'
import { TeamBoard } from '../board/index.js'
import { required, type Team, type Role } from '../loader/index.js'

/** One invocation covers a batch through the end of its work, not just admission. */
export interface Host {
  run(member: Role, input: string, signal: AbortSignal, batchId: string): Promise<string>
  observe?(event: TeamEvent): void
  notify(input: string): void
  log(event: string, detail: string): void
}
interface Question {
  member: string
  question: string
}
interface Member {
  role: Role
  queue: { id: string; text: string }[]
  batchId?: string
  running: boolean
  lastResult?: string
  failure?: string
}
/**
 * @spec One activation owns one board and one serial inbox per role. Only the host maps roles to sessions.
 * @case id=relay,desc=`review asks for a revision`,expect=`developer wakes without a Leader turn`
 * @link docs/architecture.md
 */
export class TeamRun {
  readonly id = randomUUID()
  readonly board: TeamBoard
  private readonly members = new Map<string, Member>()
  private readonly questions = new Map<string, Question>()
  private readonly controller = new AbortController()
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
    for (const role of team.members.values())
      this.members.set(role.id, { role, queue: [], running: false })
    this.board = new TeamBoard(
      team,
      this.controller.signal,
      (id, post) => {
        const hint = `${post.by} published ${post.topic}. Read it via board_read(id="${post.id}").`
        if (id === 'leader') this.notice(hint)
        else
          this.enqueue(id, hint, {
            kind: 'subscription',
            postId: post.id,
            by: post.by,
            topic: post.topic,
          })
      },
      (event) => this.record({ ...event, batchId: this.members.get(event.role)?.batchId }),
    )
    if (host.observe) this.record(activationEvent(team, limit))
  }
  private record(event: Observation) {
    try {
      this.host.observe?.({
        ...event,
        id: randomUUID(),
        activationId: this.id,
        time: new Date().toISOString(),
      })
    } catch (error) {
      this.host.log('observation failed', String(error))
    }
  }
  bound(role: string, backend: string, session?: string) {
    if (!this.closed) this.record({ type: 'member.bound', role, backend, session })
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
    const batchId = this.members.get(role)?.batchId
    if (!this.closed && batchId) this.record({ type: 'member.received', role, batchId })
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
    if (!member) throw new Error(`Unknown member ${id}`)
    return member
  }
  role(id: string) {
    return id === 'leader' ? this.team.leader : this.member(id).role
  }

  delegate(id: string, task: string) {
    if (this.paused) throw new Error('Dispatch budget exhausted')
    this.enqueue(id, 'Leader assignment: ' + required(task, 'task'), { kind: 'assignment' })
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
    if (this.paused) throw new Error('Dispatch budget exhausted')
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
      remaining: this.budget,
      paused: this.paused,
      questions: Object.fromEntries(this.questions),
      members: Array.from(this.members, ([id, m]) => ({
        id,
        config: { ...m.role.config },
        running: m.running,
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
        if (m.running || !m.queue.length || this.paused) continue
        if (this.budget === 0) {
          this.paused = true
          this.record({
            type: 'budget.exhausted',
            pending: [...this.members.values()]
              .filter((x) => x.queue.length)
              .map((x) => ({ role: x.role.id, queued: x.queue.length })),
          })
          this.pendingNotices.push(
            'Dispatch budget exhausted. Queued work is paused. Inspect team_status and report the blocker.',
          )
          break
        }
        this.budget--
        m.running = true
        void this.dispatch(m, m.queue.splice(0))
      }
      const idle = Array.from(this.members.values()).every((m) => !m.running && !m.queue.length)
      if (this.dirty && idle) {
        this.dirty = false
        if (!this.questions.size && !this.pendingNotices.length)
          this.pendingNotices.push(
            'All members are idle. Check team_status and the available evidence against the goal. Continue, ask for a decision, report a blocker or deliver.',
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
    const id = m.role.id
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
      const text = await this.host.run(m.role, input, this.controller.signal, batchId)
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
