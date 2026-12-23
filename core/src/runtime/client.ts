import type { FaultReason } from '../observation/events.js'
import type { Member } from './member.js'

export interface RunInput {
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

/** One member within an activation. Each run settles after its turn stops, unless execution is unconfirmed. */
export interface Client {
  run(turn: RunInput): Promise<string>
  /** Accept into this run only. False guarantees no delivery. Rejection means delivery is uncertain. */
  steer?(input: string): Promise<boolean>
  /** Release member resources after cancellation, including during session setup. */
  close(): Promise<void>
}

export type ClientFactory = (member: Member) => Client

/** @spec Bind backends by qualified role identity in one Main Session. Named members of a role share a factory, never a client.
 * @link docs/architecture.md#dispatch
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
