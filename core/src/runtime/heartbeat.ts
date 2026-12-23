/** @spec Only a report or an explicit review defers a reminder. Activity and transport keepalives alone do not.
 * @case id=active-without-report,desc=`a member keeps reading the Board`,expect=`one reminder until the next opportunity to deliver it`
 * @link docs/architecture.md#heartbeat
 */
export class Heartbeat {
  lastActiveAt?: string
  lastProgressAt?: string
  lastHeartbeatAt?: string
  reviewedAt?: string
  pending = false
  deliveredAt = 0

  due(startedAt: string, now: number, main: boolean) {
    const baseline = Math.max(
      Date.parse(startedAt),
      this.deliveredAt,
      Date.parse((main ? this.reviewedAt : this.lastProgressAt) ?? startedAt),
      Date.parse(this.lastHeartbeatAt ?? startedAt),
    )
    return !this.pending && now - baseline >= 10 * 60_000
  }

  times() {
    return {
      lastActiveAt: this.lastActiveAt,
      lastProgressAt: this.lastProgressAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
    }
  }
}

export const reviewReminder =
  'Playbook heartbeat: review open goals, members and their progress. Check questions and missing updates. While covering, remember the wider playbook. Act only where needed.'
export const progressReminder =
  'Playbook heartbeat: check your assignment. Use post_message with kind progress for updates. Ask the member who can resolve a blocker, or ask main for help.'
