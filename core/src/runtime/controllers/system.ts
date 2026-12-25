import type { Message } from '../../board/message.js'

export interface SystemMessage extends Pick<Message, 'topic' | 'receivers' | 'task' | 'content'> {
  readonly kind: 'message'
  readonly sender: `system:${string}`
  readonly systemId: string
  readonly references?: readonly string[]
}

// Only the message is serialized for the recipient.
export interface Envelope {
  readonly source: string
  readonly delivery?: 'reminder'
  readonly idleSignal?: AbortSignal
  readonly message: SystemMessage
}
