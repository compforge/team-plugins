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

/** One backend execution. Normal completion and ordinary errors both certify that the turn stopped. */
export interface Runner {
  run(turn: RunInput): Promise<string>
  /** Accept into this run only. False guarantees no delivery. Rejection means delivery is uncertain. */
  steer?(input: string): Promise<boolean>
}

export type RunnerFactory = (member: Member) => Runner

/** @spec Bind backends per activation. Named members of a role share a factory, never a turn.
 * @link docs/architecture.md#dispatch
 */
export class RunnerRegistry {
  private readonly byRole = new Map<string, RunnerFactory>()

  constructor(private readonly native: RunnerFactory) {}

  register(roleId: string, factory: RunnerFactory) {
    this.byRole.set(roleId, factory)
  }

  create(member: Member): Runner {
    const factory = this.byRole.get(member.spec.role.id) ?? this.native
    return factory(member)
  }
}
