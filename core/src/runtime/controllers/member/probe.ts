import type { Probe, ProbeResult } from '../../client.js'

/** @spec Run one requested check per member and kind. Cancellation invalidates its result.
 * @case id=late-check,desc=the binding changes during a probe,expect=discard the old result
 * @link docs/member.md#probe
 */
export class MemberProbes {
  private readonly checks = new Map<string, Probe>()
  private readonly active = new Map<string, AbortController>()

  constructor(probes: readonly Probe[], invalid: (kind: string) => void) {
    for (const probe of probes) {
      const { kind } = probe
      if (!kind?.trim() || this.checks.has(kind)) {
        invalid(kind)
        continue
      }
      this.checks.set(kind, probe)
    }
  }

  snapshot() {
    return Array.from(this.checks.keys(), (kind) => ({
      kind,
      pending: this.active.get(kind)?.signal.aborted === false,
    }))
  }

  async run(kind: string, timeoutMs: number, report: (result: ProbeResult) => void) {
    const probe = this.checks.get(kind)
    if (!probe || this.active.has(kind)) return
    const controller = new AbortController()
    this.active.set(kind, controller)
    const { signal } = controller
    const timer = setTimeout(() => {
      // Keep the slot until the backend settles, even if it ignores cancellation.
      controller.abort()
      if (this.active.get(kind) === controller) report({ status: 'Unknown', reason: 'ProbeTimeout' })
    }, timeoutMs)
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    let result: ProbeResult
    try {
      result = await probe.probe(signal)
    } catch {
      result = { status: 'Unknown', reason: 'ProbeFailed' }
    } finally {
      clearTimeout(timer)
      if (this.active.get(kind) === controller) this.active.delete(kind)
    }
    if (!signal.aborted) report(result)
  }

  cancel(kind: string) {
    const controller = this.active.get(kind)
    this.active.delete(kind)
    controller?.abort()
  }

  cancelAll() {
    for (const kind of this.active.keys()) this.cancel(kind)
  }
}
