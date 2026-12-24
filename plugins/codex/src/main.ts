import { MainClient, type Notice, type WaitInput, type WaitResult } from '@compforge/teamwork'

export class CodexMainClient extends MainClient {
  private readonly notices: Notice[] = []
  private readonly heartbeat = new Map<string, string>()
  private wake?: () => void
  private closed = false

  constructor(private readonly reminderDue: (playbook: string) => boolean) {
    super(({ playbook, input, heartbeat }) => {
      if (heartbeat) this.heartbeat.set(playbook, input)
      else this.notices.push({ playbook, text: input })
      this.wake?.()
    })
  }
  /** @spec Only a live wait consumes notices. Cancellation leaves pending updates for the next wait.
   * @link docs/harness.md#codex-leader
   */
  override async wait({ signal, seconds, busy }: WaitInput): Promise<WaitResult> {
    signal.throwIfAborted()
    if (this.wake) throw new Error('A wait_updates call is already pending for this Main Session')
    if (
      seconds > 0 &&
      !this.notices.length &&
      ![...this.heartbeat.keys()].some((pb) => this.reminderDue(pb)) &&
      busy()
    ) {
      const ready = Promise.withResolvers<void>()
      const wake = () => ready.resolve()
      this.wake = wake
      const timer = setTimeout(ready.resolve, seconds * 1000)
      signal.addEventListener('abort', wake, { once: true })
      try {
        signal.throwIfAborted()
        await ready.promise
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', wake)
        this.wake = undefined
      }
    }
    signal.throwIfAborted()
    if (this.closed) throw new Error('Session closed')

    const notices = this.notices.splice(0)
    for (const [playbook, text] of this.heartbeat)
      if (this.reminderDue(playbook)) notices.push({ playbook, text })
    this.heartbeat.clear()
    if (notices.length) return { status: 'updated', notices }
    return { status: busy() ? 'timeout' : 'idle' }
  }

  override async close() {
    this.closed = true
    this.wake?.()
  }
}
