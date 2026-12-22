/**
 * @spec Hosts can forward only the message, so keep the code and recovery hint in it.
 * @case id=member-quota,desc=`a new name exceeds maxMembers`,expect=`identify the limit and reuse options`
 * @link docs/architecture.md#runtime-errors
 */
export class TeamError extends Error {
  private constructor(
    readonly code:
      | 'GOAL_QUOTA_EXCEEDED'
      | 'UNKNOWN_GOAL'
      | 'MEMBER_QUOTA_EXCEEDED'
      | 'SUSPECTED_LOOP'
      | 'UNKNOWN_LOOP'
      | 'UNKNOWN_ROLE'
      | 'UNKNOWN_MEMBER',
    message: string,
  ) {
    super(`[${code}] ${message}`)
    this.name = 'TeamError'
  }

  static goalQuota(max: number) {
    return new TeamError(
      'GOAL_QUOTA_EXCEEDED',
      `Team maxGoals=${max}. Finish an existing goal before adding another. Use board_goals and board_complete_goal only for finished work.`,
    )
  }

  static unknownGoal() {
    return new TeamError(
      'UNKNOWN_GOAL',
      'Check board_goals for the exact text and createdAt of an open goal.',
    )
  }

  static memberQuota(
    target: string,
    limits: { team?: { max: number; used: number }; role?: { id: string; max: number } },
    existing: string[] = [],
  ) {
    const { team, role } = limits
    const reasons = []
    if (role) reasons.push(`role ${role.id} reached maxMembers=${role.max}`)
    if (team) reasons.push(`Team maxMembers=${team.max}, ${team.used} used`)
    const reuse = existing.length ? ` Reuse ${existing.join(', ')} when available.` : ''
    return new TeamError(
      'MEMBER_QUOTA_EXCEEDED',
      `Cannot assign ${target}. ${reasons.join('. ')}.${reuse} Check team_status or use team_cover.`,
    )
  }

  static suspectedLoop(path: string) {
    return new TeamError('SUSPECTED_LOOP', path)
  }

  static unknownLoop(id: string) {
    return new TeamError(
      'UNKNOWN_LOOP',
      `No pending loop ${id}. Check team_status for held notifications.`,
    )
  }

  static unknownRole(id: string) {
    return new TeamError('UNKNOWN_ROLE', `Unknown role ${id}. Use a role declared by the active Team.`)
  }

  static unknownMember(id: string) {
    return new TeamError('UNKNOWN_MEMBER', `Unknown member ${id}. Check team_status for assigned names.`)
  }
}
