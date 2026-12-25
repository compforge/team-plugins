import { randomUUID } from 'node:crypto'
import { required } from '../loader/index.js'

export const messageKinds = ['message', 'progress', 'question', 'answer'] as const
export type MessageKind = (typeof messageKinds)[number]
export function isMessageKind(value: string): value is MessageKind {
  return messageKinds.some((kind) => kind === value)
}

interface MessageFields {
  readonly id: string
  readonly createdAt: string
  readonly sender: string
  readonly receivers: readonly string[]
  readonly topic?: string
  readonly task?: string
  readonly replyTo?: string
  readonly content: string
}

export interface Progress extends MessageFields {
  readonly where?: string
  readonly kind: 'progress'
}
export interface Question extends MessageFields {
  readonly kind: 'question'
}
export interface Answer extends MessageFields {
  readonly kind: 'answer'
  readonly replyTo: string
}
export type Message = (MessageFields & { readonly kind: 'message' }) | Progress | Question | Answer

type InputFields = Pick<MessageFields, 'content' | 'topic' | 'task' | 'replyTo'> & {
  readonly where?: string
  readonly kind?: MessageKind
  readonly receivers?: readonly string[]
}
export type MessageInput = InputFields &
  (
    | Pick<Progress, 'kind' | 'where'>
    | { readonly kind?: 'message' | 'question'; readonly where?: never }
    | (Pick<Answer, 'kind' | 'replyTo'> & { readonly where?: never })
  )

/** Tool schemas describe a flat object. Check the conditional field before routing. */
export function validateMessageInput(input: InputFields): asserts input is MessageInput {
  required(input.content, 'content')
  if (input.kind !== undefined && !isMessageKind(input.kind)) throw new Error('Invalid message kind')
  if (input.kind === 'answer' && !input.replyTo) throw new Error('An answer requires replyTo')
  if (input.where !== undefined) {
    if (input.kind !== 'progress') throw new Error('Only progress messages accept where')
    required(input.where, 'where')
  }
  if (input.replyTo !== undefined) required(input.replyTo, 'replyTo')
  if (input.topic?.startsWith('system.')) throw new Error('System topics are reserved')
  if (input.topic !== undefined) required(input.topic, 'topic')
  if (input.task !== undefined) required(input.task, 'task')
}

/** @spec Resolve replies on this Board before reserving any member slots.
 * @case id=reply,desc=answer without explicit receivers,expect=inherit sender and task
 * @link docs/board.md#消息模型
 */
export function prepareMessage(
  sender: string,
  input: MessageInput,
  read: (id: string) => Message,
  activeTask?: string,
) {
  validateMessageInput(input)
  const { content, topic, replyTo } = input
  const original = replyTo === undefined ? undefined : read(replyTo)
  const task = input.task ?? original?.task ?? activeTask
  const fields = {
    sender,
    content,
    receivers: input.receivers ?? (original ? [original.sender] : []),
    ...(topic !== undefined && { topic }),
    ...(task !== undefined && { task }),
    ...(replyTo !== undefined && { replyTo }),
  }
  if (input.kind === 'progress')
    return { ...fields, kind: input.kind, ...(input.where !== undefined && { where: input.where }) }
  if (input.kind === 'answer') return { ...fields, kind: input.kind, replyTo: input.replyTo }
  return { ...fields, kind: input.kind ?? ('message' as const) }
}

export function createMessage(draft: ReturnType<typeof prepareMessage>, receivers: string[]): Message {
  return Object.freeze({
    ...draft,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    receivers: Object.freeze(receivers),
  })
}

// Match the Board's 120-code-point preview without scanning a long report.
export function previewContent(content: string) {
  const limit = 120
  const chars = Array.from(content.slice(0, 2 * (limit + 1)))
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : content
}
