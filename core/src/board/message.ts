import { randomUUID } from 'node:crypto'
import { required } from '../loader/index.js'

export const messageKinds = ['message', 'progress', 'question', 'answer'] as const
export type MessageKind = (typeof messageKinds)[number]
export function isMessageKind(value: string): value is MessageKind {
  return messageKinds.some((kind) => kind === value)
}

interface MessageFields {
  id: string
  sender: string
  role: string
  createdAt: string
  receivers: string[]
  content: string
  topic?: string
  task?: string
  replyTo?: string
}

export interface Progress extends MessageFields {
  kind: 'progress'
}
export interface Question extends MessageFields {
  kind: 'question'
}
export interface Answer extends MessageFields {
  kind: 'answer'
  replyTo: string
}
export type Message = (MessageFields & { kind: 'message' }) | Progress | Question | Answer

export type MessageInput = Pick<MessageFields, 'content' | 'topic' | 'task' | 'replyTo'> & {
  kind?: MessageKind
  receivers?: string[]
}

/** @spec Bind identity at publication. An answer references an original on this Board.
 * @case id=reply,desc=answer without explicit receivers,expect=inherit sender and task
 * @link docs/architecture.md#publishing-messages
 */
export function createMessage(
  sender: string,
  role: string,
  input: MessageInput,
  read: (id: string) => Message,
  activeTask?: string,
): Message {
  const { content, topic, replyTo, kind = 'message' } = input
  required(content, 'content')
  if (!isMessageKind(kind)) throw new Error('Invalid message kind')
  if (topic !== undefined) required(topic, 'topic')
  const original = replyTo === undefined ? undefined : read(required(replyTo, 'replyTo'))
  const task = input.task ?? original?.task ?? activeTask
  if (task !== undefined) required(task, 'task')
  const receivers = [...new Set(input.receivers ?? (original ? [original.sender] : []))]
  const fields = {
    id: randomUUID(),
    sender,
    role,
    createdAt: new Date().toISOString(),
    content,
    receivers,
    ...(topic !== undefined && { topic }),
    ...(task !== undefined && { task }),
    ...(replyTo !== undefined && { replyTo }),
  }
  if (kind === 'answer') {
    if (!original) throw new Error('An answer requires replyTo')
    return { ...fields, kind, replyTo: original.id }
  }
  return { ...fields, kind }
}
