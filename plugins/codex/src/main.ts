import { MainClient, type Notice, type WaitInput, type WaitResult } from '@compforge/teamwork'

export class CodexMainClient extends MainClient {
  private readonly notices: { notice: Notice; idleSignal?: AbortSignal }[] = []
  private readonly heartbeat = new Map<string, string>()
  private wake?: () => void
  private closed = false

  constructor(private readonly reminderDue: (playbook: string) => boolean) {
    super(({ playbook, input, heartbeat, idleSignal }) => {
      if (heartbeat) this.heartbeat.set(playbook, input)
      else this.notices.push({ notice: { playbook, text: input }, idleSignal })
      this.wake?.()
    })
  }
  private hasUpdates() {
    return (
      this.notices.some(({ idleSignal }) => !idleSignal?.aborted) ||
      [...this.heartbeat.keys()].some((pb) => this.reminderDue(pb))
    )
  }
  /** @spec Only a live wait consumes notices. Cancellation leaves pending updates for the next wait.
   * @case id=stale-idle,desc=work resumes after an idle wakeup,expect=keep waiting within the original timeout
   * @link docs/harness.md#codex-leader
   */
  override async wait({ signal, seconds, busy }: WaitInput): Promise<WaitResult> {
    signal.throwIfAborted()
    if (this.wake) throw new Error('A wait_updates call is already pending for this Main Session')
    if (seconds > 0 && !this.hasUpdates() && busy()) {
      let timedOut = false
      const wake = () => this.wake?.()
      const timer = setTimeout(() => {
        timedOut = true
        wake()
      }, seconds * 1000)
      signal.addEventListener('abort', wake, { once: true })
      try {
        do {
          signal.throwIfAborted()
          await new Promise<void>((resolve) => {
            this.wake = resolve
          })
        } while (!timedOut && !this.closed && !this.hasUpdates() && busy())
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', wake)
        this.wake = undefined
      }
    }
    signal.throwIfAborted()
    if (this.closed) throw new Error('Session closed')

    const notices = this.notices
      .splice(0)
      .filter(({ idleSignal }) => !idleSignal?.aborted)
      .map(({ notice }) => notice)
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
