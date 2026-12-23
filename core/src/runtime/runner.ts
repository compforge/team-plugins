import type { Member } from './member.js'

export interface MemberTurn {
  readonly member: Member
  readonly batchId: string
  readonly input: string
  readonly signal: AbortSignal
}

/** One backend execution. Resolve only after this turn has finished. */
export interface Runner {
  run(): Promise<string>
}

export type RunnerFactory = (turn: MemberTurn) => Runner

/** @spec Bind backends per activation. Named members of a role share a factory, never a turn.
 * @link docs/architecture.md#dispatch
 */
export class RunnerRegistry {
  private readonly byRole = new Map<string, RunnerFactory>()

  constructor(private readonly native: RunnerFactory) {}

  register(roleId: string, factory: RunnerFactory) {
    this.byRole.set(roleId, factory)
  }

  create(turn: MemberTurn): Runner {
    const factory = this.byRole.get(turn.member.role.id) ?? this.native
    return factory(turn)
  }
}
