import { PlaybookError } from '../errors.js'
import { randomUUID } from 'node:crypto'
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

export interface Post {
  kind: 'progress' | 'collaboration'
  createdAt: string
  id: string
  topic: string
  sender: string
  role: string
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
  private readonly topics = new Map<string, Set<Role>>()
  constructor(
    private playbook: Playbook,
    private store: BoardStore,
    private role: (id: string) => Role,
    private roster: () => BoardMember[],
    private subscriber: (role: Role, post?: Post) => string | undefined,
    private reserveSubscribers: (missing: Role[]) => void,
    private deliver: (id: string, post: Post, roles: string[]) => void,
    private record: (
      event: Extract<
        Observation,
        { type: 'board.published' | 'board.read' | 'board.goal_added' | 'board.goal_completed' }
      >,
      time?: string,
      detail?: Goal | Post,
    ) => void,
  ) {
    this.maxGoals = playbook.config.maxGoals ?? 5
    const roles = [playbook.leader, ...playbook.roles.values()]
    for (const role of roles)
      for (const writer of role.writers.values()) this.topics.set(writer.topic, new Set())
    for (const role of roles)
      for (const topic of role.subscribe) {
        if (!this.topics.has(topic)) this.topics.set(topic, new Set())
        this.topics.get(topic)!.add(role)
      }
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
    return this.route(post, [])
  }

  message(id: string, key: string | undefined, input: object, receivers: string[]) {
    const post = this.post(id, this.role(id), 'collaboration', key ?? '', input)
    return this.route(post, receivers)
  }

  private route(post: Post, receivers: string[]) {
    const { sender: id } = post
    const roles = [...(this.topics.get(post.topic) ?? [])]
    this.reserveSubscribers(roles.filter((role) => !this.subscriber(role)))
    // A Leader can receive the same post on behalf of several roles, excluding only the authoring role.
    const recipients = new Map<string, string[]>()
    for (const receiver of receivers) if (receiver !== id) recipients.set(receiver, [])
    for (const target of roles) {
      // A direct address already satisfies a watch for the same role.
      if (receivers.some((receiver) => this.role(receiver) === target)) continue
      const recipient = this.subscriber(target, post) ?? 'main'
      if (recipient === id) {
        if (target === this.role(id)) continue
        // A missing specialist still needs a capacity notice, even on a Main-authored post.
        if (this.playbook.spec === '0.4' && (id !== 'main' || target === this.playbook.leader)) continue
      }
      const matches = recipients.get(recipient) ?? []
      matches.push(target.id)
      recipients.set(recipient, matches)
    }
    this.append(post, [...recipients.keys()])
    for (const [recipient, roles] of recipients) this.deliver(recipient, post, roles)
    return structuredClone(post)
  }

  /** @spec Unaddressed progress is quiet. In 0.4 the envelope alone controls delivery. */
  report(id: string, text: string, metadata: { receivers?: string[] } = {}, key?: string) {
    const post = this.post(
      id,
      this.role(id),
      'progress',
      this.playbook.spec === '0.4' ? (key ?? '') : 'progress',
      { ...metadata, text: required(text, 'text') },
    )
    if (this.playbook.spec === '0.4') return this.route(post, metadata.receivers ?? [])
    this.append(post, [])
    return structuredClone(post)
  }

  private post(id: string, role: Role, kind: Post['kind'], topic: string, input: unknown): Post {
    return {
      id: randomUUID(),
      sender: id,
      role: role.id,
      kind,
      createdAt: new Date().toISOString(),
      topic,
      input: structuredClone(input),
    }
  }

  private append(post: Post, subscribers: string[]) {
    this.record(
      {
        type: 'board.published',
        kind: post.kind,
        role: post.sender,
        asRole: post.sender === 'main' && post.role !== 'leader' ? post.role : undefined,
        postId: post.id,
        topic: post.topic,
        input: post.input,
        subscribers,
      },
      post.createdAt,
      post,
    )
  }

  read(id: string, message: string) {
    this.role(id)
    const post = this.store.read(message)
    this.record({ type: 'board.read', role: id, via: 'read', postIds: [message] })
    return post
  }

  subscriptions(id: string) {
    const role = this.role(id)
    if (id !== 'main') return this.subscriber(role) === id ? [...role.subscribe] : []
    const subscriptions = []
    for (const [topic, roles] of this.topics)
      if ([...roles].some((target) => this.subscriber(target) === id)) subscriptions.push(topic)
    return subscriptions
  }

  /**
   * @spec Board queries return chronological previews. Before and after are exclusive
   * post IDs in publication order, independent of timestamps and current role changes.
   * @case id=large-post,desc=a report exceeds the preview budget,expect=the next page resumes without a gap
   * @link docs/architecture.md#board-contract
   */
  list(id: string, options: BoardQuery = {}) {
    const subscriptions = this.subscriptions(id)
    const { topic, query } = options
    if (
      this.playbook.spec !== '0.4' &&
      topic !== undefined &&
      topic !== 'progress' &&
      !this.topics.has(topic)
    )
      throw new Error('Unknown Board topic')
    const page = this.store.list(options)
    this.record({
      type: 'board.read',
      role: id,
      via: query === undefined ? 'list' : 'search',
      postIds: page.messages.map((m) => m.id),
    })
    return { topics: [...this.topics.keys()], subscriptions, ...page }
  }
}
