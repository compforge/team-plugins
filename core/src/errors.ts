/**
 * @spec Hosts can forward only the message, so keep the code and recovery hint in it.
 * @case id=member-quota,desc=`a new name exceeds maxMembers`,expect=`identify the limit and reuse options`
 * @link docs/architecture.md#runtime-errors
 */
export class PlaybookError extends Error {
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
    this.name = 'PlaybookError'
  }

  static goalQuota(max: number) {
    return new PlaybookError(
      'GOAL_QUOTA_EXCEEDED',
      `Playbook maxGoals=${max}. Finish an existing goal before adding another. Use read_goals and write_goal with action complete only for finished work.`,
    )
  }

  static unknownGoal() {
    return new PlaybookError(
      'UNKNOWN_GOAL',
      'Check read_goals for the exact text and createdAt of an open goal.',
    )
  }

  static memberQuota(
    target: string,
    limits: { playbook?: { max: number; used: number }; role?: { id: string; max: number } },
    existing: string[] = [],
  ) {
    const { playbook, role } = limits
    const reasons = []
    if (role) reasons.push(`role ${role.id} reached maxMembers=${role.max}`)
    if (playbook) reasons.push(`Playbook maxMembers=${playbook.max}, ${playbook.used} used`)
    const reuse = existing.length ? ` Reuse ${existing.join(', ')} and queue work if busy.` : ''
    return new PlaybookError(
      'MEMBER_QUOTA_EXCEEDED',
      `Cannot assign ${target}. ${reasons.join('. ')}.${reuse} Check playbook_status. Only if delegation is unavailable, use playbook_cover with a brief non-sensitive reason.`,
    )
  }

  static suspectedLoop(path: string) {
    return new PlaybookError('SUSPECTED_LOOP', path)
  }

  static unknownLoop(id: string) {
    return new PlaybookError(
      'UNKNOWN_LOOP',
      `No pending loop ${id}. Check playbook_status for held notifications.`,
    )
  }

  static unknownRole(id: string) {
    return new PlaybookError(
      'UNKNOWN_ROLE',
      `Unknown role ${id}. Use a role declared by the active Playbook.`,
    )
  }

  static unknownMember(id: string) {
    return new PlaybookError(
      'UNKNOWN_MEMBER',
      `Unknown member ${id}. Check playbook_status for assigned names.`,
    )
  }
}
