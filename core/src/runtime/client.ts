import type { FaultReason } from '../observation/events.js'
import type { Member } from './member.js'

export interface RunInput {
  readonly playbook: string
  readonly heartbeat: boolean
  readonly batchId: string
  readonly input: string
  readonly signal: AbortSignal
}

// Reject with this error only if the backend might still be executing the batch.
export class ExecutionUnconfirmed extends Error {
  constructor(readonly reason: FaultReason) {
    super(
      reason +
        '. Execution may still be active. Verify it has stopped and check side effects before starting new work in a fresh activation.',
    )
  }
}

/** A string completes a delegated turn. Host admission says nothing about the user's turn. */
export type RunResult = string | { delivered: true }
export interface Client {
  run(turn: RunInput): Promise<RunResult>
  /** Accept into this run only. False guarantees no delivery. Rejection means delivery is uncertain. */
  steer?(input: string): Promise<boolean>
  /** Release member resources after cancellation, including during session setup. */
  close(): Promise<void>
}

export interface WaitInput {
  signal: AbortSignal
  seconds: number
  busy(): boolean
}

export interface Notice {
  playbook: string
  text: string
}

export type WaitResult =
  { status: 'updated'; notices: Notice[] } | { status: 'idle' | 'timeout' | 'yield' }

/** @spec Serialize admission to the existing Main Session across all its Boards.
 * @case id=shared-main,desc=one Board closes during another delivery,expect=skip cancelled input and preserve the session
 * @link docs/harness.md#mainclient-与宿主通知
 */
export class MainClient implements Client {
  private tail = Promise.resolve()
  constructor(private readonly deliver: (turn: RunInput) => void | Promise<void>) {}
  async run(turn: RunInput): Promise<RunResult> {
    const delivery = this.tail.then(() => {
      turn.signal.throwIfAborted()
      return this.deliver(turn)
    })
    this.tail = delivery.catch(() => {})
    await delivery
    return { delivered: true }
  }
  /** @spec Push hosts can wake Main after it yields. Waiting must never join the delivery queue.
   * @link docs/harness.md#mainclient-与宿主通知
   */
  async wait({ signal, seconds, busy }: WaitInput): Promise<WaitResult> {
    signal.throwIfAborted()
    if (!busy()) return { status: 'idle' }
    return { status: seconds === 0 ? 'timeout' : 'yield' }
  }
  // Each Board cancels its own signal. Only the harness can close the user's thread.
  async close() {}
}

export type ClientFactory = (member: Member) => Client

/** @spec Bind backends by qualified role identity in one Main Session. Named members of a role share a factory, never a client.
 * @link docs/harness.md#clientregistry
 */
export class ClientRegistry {
  private readonly byRole = new Map<string, ClientFactory>()

  constructor(private readonly native?: ClientFactory) {}

  register(roleId: string, factory: ClientFactory) {
    this.byRole.set(roleId, factory)
  }

  create(member: Member): Client {
    const factory = this.byRole.get(member.spec.role.identity) ?? this.native
    if (!factory) throw new Error('No client for ' + member.spec.role.identity)
    return factory(member)
  }
}
