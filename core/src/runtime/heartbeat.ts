/** @spec Only a report or an explicit review defers a reminder. Activity and transport keepalives alone do not.
 * @case id=active-without-report,desc=`a member keeps reading the Board`,expect=`one reminder until the next opportunity to deliver it`
 * @link docs/member.md#heartbeat
 */
export class Heartbeat {
  reviewedAt?: string
  pending = false
  deliveredAt = 0

  due(startedAt: string, now: number, reportedAt?: string, remindedAt?: string) {
    const baseline = Math.max(
      Date.parse(startedAt),
      this.deliveredAt,
      Date.parse(reportedAt ?? startedAt),
      Date.parse(remindedAt ?? startedAt),
    )
    return !this.pending && now - baseline >= 10 * 60_000
  }
}

export const reviewReminder =
  'Playbook heartbeat: review open goals, members and their progress. Check questions and missing updates. Act only where needed.'
export const progressReminder =
  'Playbook heartbeat: check your assignment. Use post_message with kind progress for updates. Ask the member who can resolve a blocker, or ask main for help.'
