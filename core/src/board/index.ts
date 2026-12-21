import { randomUUID } from 'node:crypto'
import { required, type Team } from '../loader/index.js'

interface Post {
  id: string
  topic: string
  by: string
  input: unknown
}

/**
 * @spec One activation owns an append-only history. Reads never change subscribers.
 * @case id=invalid-post,desc=`missing required field`,expect=`no entry and no wakeup`
 * @link docs/architecture.md#board-contract
 */
export class TeamBoard {
  private readonly posts = new Map<string, Post>()
  private readonly topics = new Map<string, Set<string>>()
  constructor(
    private team: Team,
    private signal: AbortSignal,
    private deliver: (role: string, hint: string) => void,
  ) {
    const roles = [team.leader, ...team.members.values()]
    for (const role of roles)
      for (const writer of role.writers.values()) this.topics.set(writer.topic, new Set())
    for (const role of roles) for (const topic of role.subscribe) this.topics.get(topic)!.add(role.id)
    signal.addEventListener('abort', () => this.posts.clear(), { once: true })
  }

  private role(id: string) {
    this.signal.throwIfAborted()
    const role = id === 'leader' ? this.team.leader : this.team.members.get(id)
    if (!role) throw new Error('Unknown role ' + id)
    return role
  }

  publish(id: string, name: string, input: unknown) {
    const tool = this.role(id).writers.get(name)
    if (!tool) throw new Error(id + ' cannot write with ' + name)
    if (!tool.validate(input)) {
      const issue = tool.validate.errors?.[0]
      throw new Error(
        name + ' ' + (issue?.instancePath ?? '') + ' ' + (issue?.message ?? 'invalid input'),
      )
    }
    const post = { id: randomUUID(), by: id, topic: tool.topic, input: structuredClone(input) }
    this.posts.set(post.id, post)
    for (const role of this.topics.get(post.topic)!)
      if (role !== id)
        this.deliver(role, `${id} published ${post.topic}. Read it via board_read(id="${post.id}").`)
    return structuredClone(post)
  }

  read(id: string, message: string) {
    this.role(id)
    const post = this.posts.get(message)
    if (!post) throw new Error('Unknown Board message')
    return structuredClone(post)
  }

  list(id: string, topic?: string, after?: string, query?: string) {
    const role = this.role(id)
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
    return {
      topics: [...this.topics.keys()],
      subscriptions: [...role.subscribe],
      messages: structuredClone(messages),
      cursor,
    }
  }
}
