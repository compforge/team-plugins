import { PlaybookError } from '../errors.js'
import { randomUUID } from 'node:crypto'
import { required, type Playbook, type Role } from '../loader/index.js'
import type { BoardSnapshot } from './store.js'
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

export interface Post {
  kind: 'progress' | 'collaboration'
  createdAt: string
  id: string
  topic: string
  by: string
  asRole?: string
  input: unknown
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
  private readonly posts = new Map<string, Post>()
  private readonly topics = new Map<string, Set<Role>>()
  constructor(
    playbook: Playbook,
    signal: AbortSignal,
    private role: (id: string) => Role,
    private roster: () => BoardMember[],
    private subscriber: (role: Role) => string | undefined,
    private reserveSubscribers: (missing: Role[]) => void,
    private deliver: (id: string, post: Post, roles: string[]) => void,
    private record: (
      event: Extract<
        Observation,
        { type: 'board.published' | 'board.read' | 'board.goal_added' | 'board.goal_completed' }
      >,
      time?: string,
      completed?: Goal,
    ) => void,
  ) {
    this.maxGoals = playbook.config.maxGoals ?? 5
    const roles = [playbook.leader, ...playbook.roles.values()]
    for (const role of roles)
      for (const writer of role.writers.values()) this.topics.set(writer.topic, new Set())
    for (const role of roles) for (const topic of role.subscribe) this.topics.get(topic)!.add(role)
    signal.addEventListener('abort', () => this.posts.clear(), { once: true })
  }

  members(id: string) {
    this.role(id)
    this.record({ type: 'board.read', role: id, via: 'members', postIds: [] })
    return this.roster()
  }

  // Hydration bypasses publish and its subscriptions. Past posts are evidence, never fresh work.
  restore(saved: BoardSnapshot) {
    this.openGoals.push(...saved.goals)
    const latest = saved.history.findLast((op) => op.action === 'add')
    if (latest) this.lastGoalTime = Date.parse(latest.time)
    for (const message of saved.messages) this.posts.set(message.id, message)
  }

  get hasGoals() {
    return this.openGoals.length > 0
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

  publish(id: string, name: string, input: unknown) {
    const role = this.role(id)
    const tool = role.writers.get(name)
    if (!tool) throw new Error(id + ' cannot write with ' + name)
    if (!tool.validate(input)) {
      const issue = tool.validate.errors?.[0]
      throw new Error(
        name + ' ' + (issue?.instancePath ?? '') + ' ' + (issue?.message ?? 'invalid input'),
      )
    }
    const post = this.post(id, role, 'collaboration', tool.topic, input)
    const roles = [...this.topics.get(post.topic)!]
    this.reserveSubscribers(roles.filter((role) => !this.subscriber(role)))
    // A Leader can receive the same post on behalf of several roles, excluding only the authoring role.
    const recipients = new Map<string, string[]>()
    for (const target of roles) {
      const recipient = this.subscriber(target) ?? 'main'
      if (recipient === id && target === role) continue
      const matches = recipients.get(recipient) ?? []
      matches.push(target.id)
      recipients.set(recipient, matches)
    }
    this.append(post, [...recipients.keys()])
    for (const [recipient, roles] of recipients) this.deliver(recipient, post, roles)
    return structuredClone(post)
  }

  /** @spec A progress report is readable by all members and never routed to topic subscribers. */
  report(id: string, text: string) {
    const post = this.post(id, this.role(id), 'progress', 'progress', { text: required(text, 'text') })
    this.append(post, [])
    return structuredClone(post)
  }

  private post(id: string, role: Role, kind: Post['kind'], topic: string, input: unknown): Post {
    const post: Post = {
      id: randomUUID(),
      by: id,
      kind,
      createdAt: new Date().toISOString(),
      topic,
      input: structuredClone(input),
    }
    if (id === 'main' && role.id !== 'leader') post.asRole = role.id
    return post
  }

  private append(post: Post, subscribers: string[]) {
    this.record(
      {
        type: 'board.published',
        kind: post.kind,
        role: post.by,
        asRole: post.asRole,
        postId: post.id,
        topic: post.topic,
        input: post.input,
        subscribers,
      },
      post.createdAt,
    )
    this.posts.set(post.id, post)
  }

  read(id: string, message: string) {
    this.role(id)
    const post = this.posts.get(message)
    if (!post) throw new Error('Unknown Board message')
    this.record({ type: 'board.read', role: id, via: 'read', postIds: [message] })
    return structuredClone(post)
  }

  subscriptions(id: string) {
    const role = this.role(id)
    if (id !== 'main') return this.subscriber(role) === id ? [...role.subscribe] : []
    const subscriptions = []
    for (const [topic, roles] of this.topics)
      if ([...roles].some((target) => this.subscriber(target) === id)) subscriptions.push(topic)
    return subscriptions
  }

  list(
    id: string,
    topic?: string,
    after?: string,
    query?: string,
    kind?: Post['kind'],
    member?: string,
  ) {
    const subscriptions = this.subscriptions(id)
    if (topic !== undefined && topic !== 'progress' && !this.topics.has(topic))
      throw new Error('Unknown Board topic')
    if (after !== undefined && !this.posts.has(after)) throw new Error('Unknown Board cursor')
    const needle = query === undefined ? undefined : required(query, 'query').toLowerCase()
    const messages: Post[] = []
    let skipping = after !== undefined
    let cursor: string | undefined
    for (const post of this.posts.values()) {
      if (skipping) {
        if (post.id === after) skipping = false
        continue
      }
      if (kind && post.kind !== kind) continue
      if (member && post.by !== member) continue
      if (topic && post.topic !== topic) continue
      if (needle && !JSON.stringify(post).toLowerCase().includes(needle)) continue
      if (messages.length === 30) {
        cursor = messages.at(-1)!.id
        break
      }
      messages.push(post)
    }
    this.record({
      type: 'board.read',
      role: id,
      via: needle === undefined ? 'list' : 'search',
      postIds: messages.map((m) => m.id),
    })
    return {
      topics: [...this.topics.keys()],
      subscriptions,
      messages: structuredClone(messages),
      cursor,
    }
  }
}
