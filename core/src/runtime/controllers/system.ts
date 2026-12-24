export interface SystemMessage {
  readonly kind: 'system'
  readonly source: string
  readonly receivers: readonly string[]
  readonly content: string
  readonly task?: string
  readonly references?: readonly string[]
  readonly delivery?: 'reminder'
}

export type Envelope = SystemMessage & { systemId: string }
