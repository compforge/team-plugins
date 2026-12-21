import { board, type MessageView as Message } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { required, topicChannel, type Team } from './loader.js'

function project(m: Message) {
  return {
    id: m.id,
    thread: m.re ?? m.id,
    topic: m.channel + '.' + m.labels.event,
    by: m.by.actor,
    text: m.text,
  }
}

/** @spec Teamwork owns role identity and routing. Board stores each published message once. */
export class TeamBoard {
  private readonly backend = local({ memory: true })
  private readonly shared = board({ backend: this.backend })
  private readonly subscriptions = new Map<string, Set<string>>()
  private readonly followers = new Map<string, Set<string>>()
  constructor(
    private team: Team,
    private signal: AbortSignal,
    private deliver: (role: string, hint: string) => void,
  ) {
    for (const role of [team.leader, ...team.members.values()])
      this.subscriptions.set(role.id, new Set(role.board.subscribe))
    signal.addEventListener('abort', () => this.backend.close(), { once: true })
  }
  private role(id: string) {
    this.signal.throwIfAborted()
    const role = id === 'leader' ? this.team.leader : this.team.members.get(id)
    if (!role) throw new Error(`Unknown role ${id}`)
    return role
  }
  list(id: string) {
    const { read } = this.role(id).board
    if (!read.length) throw new Error(`${id} cannot list channels`)
    return {
      channels: [...read],
      subscriptions: [...this.subscriptions.get(id)!],
    }
  }
  private access(id: string, mode: 'read' | 'write', name: string) {
    const { board } = this.role(id)
    if (!board[mode].includes(name)) throw new Error(`${id} cannot ${mode} channel ${name}`)
  }

  async post(id: string, topic: string, text: string, replyTo?: string) {
    const channel = topicChannel(topic)
    this.access(id, 'write', channel)
    const actor = this.shared.as(id)
    const options = { text: required(text, 'text'), labels: { event: topic.split('.')[1]! } }
    if (replyTo) {
      this.access(id, 'read', channel)
      const root = await actor.thread(replyTo)
      if (root.message.channel !== channel) throw new Error('Replies must stay in the original channel')
      this.signal.throwIfAborted()
    }
    const msg = replyTo ? await actor.reply(replyTo, options) : await actor.post(channel, options)
    this.signal.throwIfAborted()
    const item = project(msg)
    const followers = this.followers.get(item.thread) ?? new Set<string>()
    this.followers.set(item.thread, followers)
    const recipients = new Set(followers)
    const access = this.role(id).board
    if (access.read.includes(channel)) followers.add(id)
    for (const [role, topics] of this.subscriptions) if (topics.has(topic)) recipients.add(role)
    recipients.delete(id)
    const hint = `${id} published ${topic} #${msg.id}. Read thread ${item.thread} via board_read(channel="${channel}", thread="${item.thread}").`
    // A follower who also subscribes to this topic receives just one wake.
    for (const role of recipients) this.deliver(role, hint)
    return item
  }

  async read(id: string, channel: string, thread?: string, after?: string) {
    this.access(id, 'read', channel)
    const actor = this.shared.as(id)
    const options = { limit: 30, after }
    if (thread) {
      const page = await actor.thread(thread, options)
      if (page.message.channel !== channel) throw new Error('Thread not in channel')
      return { root: project(page.message), messages: page.replies.map(project), cursor: page.cursor }
    }
    const page = await actor.channel(channel).messages(options)
    return { messages: page.messages.map(project), cursor: page.cursor }
  }

  subscribe(id: string, topic: string, enabled: boolean) {
    this.access(id, 'read', topicChannel(topic))
    const topics = this.subscriptions.get(id)!
    if (enabled) topics.add(topic)
    else topics.delete(topic)
    return [...topics]
  }
}
