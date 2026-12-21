import { randomUUID } from 'node:crypto'
import { TeamBoard } from '../board/index.js'
import { required, type Team, type Role } from '../loader/index.js'

/** One invocation covers a batch through the end of its work, not just admission. */
export interface Host {
  run(member: Role, input: string, signal: AbortSignal): Promise<string>
  notify(input: string): void
  log(event: string, detail: string): void
}
interface Question {
  member: string
  question: string
}
interface Member {
  role: Role
  queue: string[]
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
    this.board = new TeamBoard(team, this.controller.signal, (id, hint) => {
      if (id === 'leader') this.notice(hint)
      else this.enqueue(id, hint)
    })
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
    this.enqueue(id, 'Leader assignment: ' + required(task, 'task'))
  }

  ask(id: string, question: string) {
    this.member(id)
    const key = randomUUID()
    this.questions.set(key, { member: id, question: required(question, 'question') })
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
    this.enqueue(pending.member, `Leader answer to "${pending.question}": ${required(text, 'answer')}`)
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
  private enqueue(id: string, input: string) {
    const m = this.member(id)

    m.queue.push(input)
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
          this.pendingNotices.push(
            'Dispatch budget exhausted. Queued work is paused. Inspect team_status and report the blocker.',
          )
          break
        }
        this.budget--
        m.running = true
        void this.dispatch(m, m.queue.splice(0).join('\n'))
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

  private async dispatch(m: Member, input: string) {
    const id = m.role.id
    this.host.log('dispatch', `${id}, remaining=${this.budget}`)
    m.failure = undefined
    m.lastResult = undefined
    try {
      const text = await this.host.run(m.role, input, this.controller.signal)
      if (!this.closed) m.lastResult = text
    } catch (error) {
      if (this.closed) return
      m.failure = String(error)
      this.host.log('failed', id + ' ' + m.failure)
      this.notice(`${id} failed: ${m.failure}. Inspect team_status before continuing.`)
    } finally {
      m.running = false
      if (!this.closed) {
        this.host.log('settled', id)
        this.schedule()
      }
    }
  }
  close() {
    if (this.closed) return
    this.controller.abort()
  }
}
