import type { Envelope, SystemMessage } from '../system.js'
import type { BoardMember, Goal } from '../../../board/index.js'
import type { Message } from '../../../board/message.js'
import type { BoardStore } from '../../../board/store.js'

export type BoardChange =
  'roster.changed' | 'tick' | 'message.published' | 'member.changed' | 'goal.changed'

export interface Publication {
  readonly message: Message
  readonly subscribers: readonly string[]
}

export interface RosterChange {
  readonly role: string
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly members: readonly string[]
}

export interface ReadonlyBoard {
  watched(topic: string): boolean
  readonly rosterChanges: readonly RosterChange[]
  readonly name: string
  readonly members: readonly Readonly<
    BoardMember & {
      probes: readonly { readonly kind: string; readonly pending: boolean }[]
      reviewedAt?: string
      reminderPending: boolean
      reminderDeliveredAt?: number
    }
  >[]
  readonly goals: readonly Readonly<Goal>[]
  readonly messages: {
    readonly published: readonly Publication[]
    readonly list: BoardStore['list']
    readonly read: BoardStore['read']
  }
}

// The runtime assigns the sender and message identity from the registration.
export type Recommendation = Omit<SystemMessage, 'kind' | 'sender' | 'systemId'> & {
  delivery?: Envelope['delivery']
  suppressed?: 'cooldown'
  unlessNotified?: boolean
}

// Board rules can flag silence. Readiness, activity and probe results remain member-owned.
export type BoardEffect = Recommendation | { member: string; condition: 'Silent' }

// Identify evidence in goals, members or messages. Address the member who can resolve it.
export interface BoardController {
  reconcile(board: ReadonlyBoard, now: number): readonly BoardEffect[]
}

export interface ControllerRegistration {
  name: string
  triggers?: readonly BoardChange[]
  create(): BoardController
}

export function working(board: ReadonlyBoard) {
  return board.members.some((m) => m.id !== 'main' && (m.phase === 'running' || m.phase === 'queued'))
}
