import { randomUUID } from 'node:crypto'
import { PlaybookError } from '../errors.js'
import { createMessage, prepareMessage, type Message, type MessageInput } from './message.js'
import { required, type Playbook, type Role } from '../loader/index.js'
import type { BoardStore } from './store.js'
import type { BoardQuery } from './messages.js'
import type { Observation } from '../observation/events.js'

import type { MemberMetadata, MemberStatus } from '../runtime/member.js'

export interface BoardMember extends MemberMetadata, Omit<MemberStatus, 'fault'> {
  role: string
}

export interface Goal {
  id: string
  updatedAt: string
  playbook: string
  text: string
  createdAt: string
}

export type MessageRoute = Pick<Message, 'sender' | 'receivers' | 'topic' | 'task'>

// A publication is visible to readers before any recipient can run.
export interface MessageRouter {
  plan(
    route: MessageRoute,
    implicitReply: boolean,
  ): {
    receivers: string[]
    subscribers: string[]
    deliver(message: Message): void
  }
}

/**
 * @spec Each session and Playbook own a roster, goals and append-only message history. Only publishing wakes subscribers.
 * @case id=invalid-post,desc=`missing required field`,expect=`no entry and no wakeup`
 * @link docs/board.md#共享上下文与工具
 */
export class Board {
  readonly maxGoals: number
  private readonly openGoals: Goal[] = []
  private lastGoalTime = -1
  constructor(
    private playbook: Playbook,
    private store: BoardStore,
    private role: (id: string) => Role,
    private roster: () => BoardMember[],
    private router: MessageRouter,
    private record: (
      event: Extract<
        Observation,
        {
          type:
            | 'board.published'
            | 'board.read'
            | 'board.goal_added'
            | 'board.goal_updated'
            | 'board.goal_completed'
        }
      >,
      time?: string,
      detail?: Goal | Message,
    ) => void,
  ) {
    this.maxGoals = playbook.config.maxGoals ?? 5
  }

  reviewMembers(id: string) {
    this.role(id)
    this.record({ type: 'board.read', role: id, via: 'members', postIds: [] })
  }
  members(id: string) {
    this.reviewMembers(id)
    return this.roster()
  }

  restore(saved: { goals: Goal[]; lastGoalTime: number }) {
    this.openGoals.push(...saved.goals)
    this.lastGoalTime = saved.lastGoalTime
  }

  get currentGoal() {
    return this.openGoals[0]?.text
  }
  goalSnapshot() {
    return structuredClone(this.openGoals)
  }
  goals(id: string) {
    this.role(id)
    this.record({ type: 'board.read', role: id, via: 'goals', postIds: [] })
    return this.goalSnapshot()
  }

  // Keep edits and completion ordered in the timeline even within one clock tick.
  private nextGoalTime() {
    this.lastGoalTime = Math.max(Date.now(), this.lastGoalTime + 1)
    return new Date(this.lastGoalTime).toISOString()
  }

  private goalIndex(goalId: string) {
    const index = this.openGoals.findIndex((g) => g.id === goalId)
    if (index < 0) throw PlaybookError.unknownGoal()
    return index
  }

  /** @spec Only an omitted ID creates a goal. Edits keep the goal's position and consume no slots.
   * @case id=edit-at-capacity,desc=Leader refines the first goal on a full Board,expect=the same goal stays first without waking anyone
   * @link docs/board.md#目标
   */
  upsertGoal(id: string, text: string, goalId?: string) {
    this.role(id)
    if (id !== 'main') throw new Error('Only the Leader can write Board goals')
    required(text, 'goal')
    if (goalId !== undefined) {
      const index = this.goalIndex(goalId)
      const current = this.openGoals[index]!
      if (current.text === text) return { ...current }
      const updatedAt = this.nextGoalTime()
      const goal = { ...current, text, updatedAt }
      this.record(
        { type: 'board.goal_updated', role: id, goalId, createdAt: goal.createdAt, input: text },
        updatedAt,
        goal,
      )
      this.openGoals[index] = goal
      return { ...goal }
    }

    if (this.openGoals.length >= this.maxGoals) throw PlaybookError.goalQuota(this.maxGoals)
    const createdAt = this.nextGoalTime()
    const goal = {
      id: randomUUID(),
      playbook: this.playbook.name,
      text,
      createdAt,
      updatedAt: createdAt,
    }
    this.record({ type: 'board.goal_added', role: id, goalId: goal.id, input: text }, createdAt, goal)
    this.openGoals.push(goal)
    return { ...goal }
  }

  completeGoal(id: string, goalId: string) {
    this.role(id)
    if (id !== 'main') throw new Error('Only the Leader can complete Board goals')
    const index = this.goalIndex(goalId)
    const completed = this.openGoals[index]!
    this.record({ type: 'board.goal_completed', role: id, goalId }, this.nextGoalTime(), completed)
    this.openGoals.splice(index, 1)
    return completed
  }

  publish(id: string, input: MessageInput, activeTask?: string) {
    this.role(id)
    const draft = prepareMessage(id, input, (ref) => this.store.read(ref), activeTask)
    const implicit = !!input.replyTo && input.receivers === undefined
    if (implicit && this.store.removedSince(draft.receivers[0]!, input.replyTo!))
      throw new Error('Original sender was removed. Specify a current receiver.')
    return this.post(draft, implicit)
  }

  publishSystem(sender: `system:${string}`, topic: string, content: string) {
    if (!topic.startsWith('system.')) throw new Error('Expected a system topic')
    return this.post({ sender, topic, content, receivers: [], kind: 'message' }, false)
  }

  private post(draft: ReturnType<typeof prepareMessage>, implicit: boolean) {
    const { receivers, subscribers, deliver } = this.router.plan(draft, implicit)
    const message = createMessage(draft, receivers)
    this.record(
      {
        type: 'board.published',
        kind: message.kind,
        role: message.sender,
        postId: message.id,
        topic: message.topic,
        input: message,
        subscribers,
      },
      message.createdAt,
      message,
    )
    deliver(message)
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
   * @link docs/board.md#读取消息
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
