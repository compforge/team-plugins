import { PlaybookError } from '../errors.js'
import { createMessage, type Message, type MessageInput } from './message.js'
import { required, type Playbook, type Role } from '../loader/index.js'
import type { BoardStore } from './store.js'
import type { BoardQuery } from './messages.js'
import type { Observation } from '../observation/events.js'

export function memberState(member: {
  fault?: unknown
  running: boolean
  receivedAt?: string
  queue: readonly unknown[]
}) {
  if (member.fault) return 'faulted'
  if (member.running) return member.receivedAt ? 'working' : 'dispatched'
  return member.queue.length ? 'queued' : 'idle'
}

export interface BoardMember {
  identity: string
  id: string
  name: string
  role: string
  state: ReturnType<typeof memberState>
  joinedAt: string
  lastWakeAt?: string
  lastActiveAt?: string
  lastProgressAt?: string
  lastHeartbeatAt?: string
}

export interface Goal {
  text: string
  createdAt: string
}

// A publication is visible to readers before any recipient can run.
export interface MessageRouter {
  plan(message: Message): { subscribers: string[]; deliver(): void }
}

/**
 * @spec Each session and Playbook own a roster, goals and append-only message history. Only publishing wakes subscribers.
 * @case id=invalid-post,desc=`missing required field`,expect=`no entry and no wakeup`
 * @link docs/architecture.md#board-contract
 */
export class Board {
  readonly maxGoals: number
  private readonly openGoals: Goal[] = []
  private lastGoalTime = -1
  constructor(
    playbook: Playbook,
    private store: BoardStore,
    private role: (id: string) => Role,
    private roster: () => BoardMember[],
    private router: MessageRouter,
    private record: (
      event: Extract<
        Observation,
        { type: 'board.published' | 'board.read' | 'board.goal_added' | 'board.goal_completed' }
      >,
      time?: string,
      detail?: Goal | Message,
    ) => void,
  ) {
    this.maxGoals = playbook.config.maxGoals ?? 5
  }

  members(id: string) {
    this.role(id)
    this.record({ type: 'board.read', role: id, via: 'members', postIds: [] })
    return this.roster()
  }

  restore(saved: { goals: Goal[]; lastGoalTime: number }) {
    this.openGoals.push(...saved.goals)
    this.lastGoalTime = saved.lastGoalTime
  }

  goals(id: string) {
    this.role(id)
    this.record({ type: 'board.read', role: id, via: 'goals', postIds: [] })
    return structuredClone(this.openGoals)
  }

  /** @spec Goal order records what was added, without inferring which goals still apply.
   * @case id=coexisting-goals,desc=`Leader adds a second goal`,expect=`both remain visible without waking anyone`
   * @link docs/architecture.md#board-contract
   */
  addGoal(id: string, text: string) {
    this.role(id)
    if (id !== 'main') throw new Error('Only the Leader can add Board goals')
    required(text, 'goal')
    if (this.openGoals.length >= this.maxGoals) throw PlaybookError.goalQuota(this.maxGoals)
    // A completion references text and createdAt. Never reuse a timestamp, even after removal.
    this.lastGoalTime = Math.max(Date.now(), this.lastGoalTime + 1)
    const goal = { text, createdAt: new Date(this.lastGoalTime).toISOString() }
    this.record({ type: 'board.goal_added', role: id, input: goal.text }, goal.createdAt)
    this.openGoals.push(goal)
    return { ...goal }
  }

  completeGoal(id: string, goal: Goal) {
    this.role(id)
    if (id !== 'main') throw new Error('Only the Leader can complete Board goals')
    const index = this.openGoals.findIndex((g) => g.createdAt === goal.createdAt && g.text === goal.text)
    if (index < 0) throw PlaybookError.unknownGoal()
    const completed = this.openGoals[index]!
    this.record({ type: 'board.goal_completed', role: id, index }, undefined, completed)
    this.openGoals.splice(index, 1)
    return completed
  }

  publish(id: string, input: MessageInput, activeTask?: string) {
    const message = createMessage(id, this.role(id).id, input, (ref) => this.store.read(ref), activeTask)
    const { subscribers, deliver } = this.router.plan(message)
    this.record(
      {
        type: 'board.published',
        kind: message.kind,
        role: id,
        asRole: id === 'main' && message.role !== 'leader' ? message.role : undefined,
        postId: message.id,
        topic: message.topic,
        input: message,
        subscribers,
      },
      message.createdAt,
      message,
    )
    deliver()
    return message
  }

  report(id: string, text: string) {
    return this.publish(id, { kind: 'progress', content: text })
  }

  read(id: string, message: string) {
    this.role(id)
    const post = this.store.read(message)
    this.record({ type: 'board.read', role: id, via: 'read', postIds: [message] })
    return post
  }

  /**
   * @spec Board queries return chronological previews. Before and after are exclusive
   * post IDs in publication order, independent of timestamps and current role changes.
   * @case id=large-post,desc=a report exceeds the preview budget,expect=the next page resumes without a gap
   * @link docs/architecture.md#board-contract
   */
  list(id: string, options: BoardQuery = {}) {
    this.role(id)
    const { query } = options
    const page = this.store.list(options)
    this.record({
      type: 'board.read',
      role: id,
      via: query === undefined ? 'list' : 'search',
      postIds: page.messages.map((m) => m.id),
    })
    return page
  }
}
