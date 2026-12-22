import { randomUUID } from 'node:crypto'
import { required, type Team, type Role } from '../loader/index.js'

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
  id: string
  name: string
  role: string
  state: ReturnType<typeof memberState>
  joinedAt: string
  lastWakeAt?: string
}

interface Post {
  id: string
  topic: string
  by: string
  input: unknown
}

/**
 * @spec Each activation owns its roster, goals and append-only message history. Only publishing wakes subscribers.
 * @case id=invalid-post,desc=`missing required field`,expect=`no entry and no wakeup`
 * @link docs/architecture.md#board-contract
 */
export class TeamBoard {
  private recentGoals: string[] = []
  private readonly posts = new Map<string, Post>()
  private readonly topics = new Map<string, Set<Role>>()
  constructor(
    team: Team,
    signal: AbortSignal,
    private role: (id: string) => Role,
    private roster: () => BoardMember[],
    private subscriber: (role: Role) => string,
    private deliver: (id: string, post: Post) => void,
    private record: (
      event: Extract<Observation, { type: 'board.published' | 'board.read' | 'board.goals' }>,
    ) => void,
  ) {
    const roles = [team.leader, ...team.roles.values()]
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

  goals(id: string) {
    this.role(id)
    this.record({ type: 'board.read', role: id, via: 'goals', postIds: [] })
    return [...this.recentGoals]
  }

  updateGoals(id: string, goals: string[]) {
    this.role(id)
    if (id !== 'leader') throw new Error('Only the Leader can update Board goals')
    if (!Array.isArray(goals)) throw new Error('Expected a list of goals')
    this.recentGoals = Array.from(goals, (goal) => required(goal, 'goal'))
    this.record({ type: 'board.goals', role: id, input: [...this.recentGoals] })
    return [...this.recentGoals]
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
    const post = { id: randomUUID(), by: id, topic: tool.topic, input: structuredClone(input) }
    this.posts.set(post.id, post)
    const subscribers = [...this.topics.get(post.topic)!]
      .map(this.subscriber)
      .filter((subscriber) => subscriber !== id)
    this.record({
      type: 'board.published',
      role: id,
      postId: post.id,
      topic: post.topic,
      input: post.input,
      subscribers,
    })
    for (const recipient of subscribers) this.deliver(recipient, post)
    return structuredClone(post)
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
    return this.subscriber(role) === id ? [...role.subscribe] : []
  }

  list(id: string, topic?: string, after?: string, query?: string) {
    const subscriptions = this.subscriptions(id)
    if (topic !== undefined && !this.topics.has(topic)) throw new Error('Unknown Board topic')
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
