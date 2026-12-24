import {
  ExecutionUnconfirmed,
  type Client,
  type ClientInput,
  type MemberObserver,
} from '@compforge/teamwork'

export interface BackendInput extends ClientInput {
  ready(): void
  activity: MemberObserver['onActivity']
}

export interface Backend {
  readonly probes?: Client['probes']
  run(input: BackendInput): Promise<string>
  steer?(text: string): Promise<boolean>
  close(): Promise<void>
}

/** @spec These plugins serialize native turns. Core only waits for inbox admission.
 * @case id=late-steer,desc=turn finishes during steering,expect=settle the offer before reusing the session
 * @link docs/harness.md#client-契约
 */
export function memberClient(observer: MemberObserver, backend: Backend): Client {
  type Entry = { input: ClientInput; steer: boolean }
  const inbox: Entry[] = []
  let closed = false
  let active = false
  let offer: (() => void) | undefined

  async function process(input: ClientInput) {
    const { signal } = input
    active = true
    observer.onBusy(input)
    let ended = false
    let steering: Promise<void> | undefined

    async function consume() {
      while (!closed && !ended && backend.steer) {
        const entry = inbox[0]
        if (!entry?.steer || entry.input.task !== input.task) return
        const settle = observer.onSteer(entry.input)
        let outcome: 'accepted' | 'declined' | 'unknown'
        try {
          outcome = (await backend.steer(entry.input.input)) ? 'accepted' : 'declined'
        } catch {
          outcome = 'unknown'
        }
        if (closed) return
        settle(outcome)
        if (outcome === 'declined') {
          entry.steer = false
          return
        }
        inbox.shift()
      }
    }
    function pump() {
      if (!backend.steer || steering || ended || !inbox[0]?.steer || inbox[0].input.task !== input.task)
        return
      steering = consume().finally(() => {
        steering = undefined
        pump()
      })
    }
    try {
      let result: string
      try {
        result = await backend.run({
          ...input,
          ready() {
            if (ended || closed) return
            offer = pump
            pump()
          },
          activity(kind, name) {
            if (!ended && !closed) observer.onActivity(kind, name)
          },
        })
      } finally {
        ended = true
        offer = undefined
        await steering
      }
      if (!closed) observer.onResult(result)
    } catch (error) {
      if (closed || signal.aborted) return
      if (error instanceof ExecutionUnconfirmed) {
        closed = true
        if (inbox.length)
          error.message +=
            ' Unstarted deliveries: ' + inbox.map((e) => e.input.postId ?? e.input.deliveryId).join(', ')
        inbox.length = 0
      }
      observer.onError(error)
    }
    if (closed || signal.aborted) return
    const next = inbox.shift()
    if (next) void process(next.input)
    else {
      active = false
      observer.onIdle()
    }
  }

  async function admit(input: ClientInput, steer: boolean) {
    input.signal.throwIfAborted()
    if (closed) throw new Error('Member inbox closed')
    if (!active) void process(input)
    else {
      inbox.push({ input, steer })
      offer?.()
    }
  }
  return {
    probes: backend.probes,
    run: (input) => admit(input, false),
    steer: (input) => admit(input, true),
    async close() {
      closed = true
      inbox.length = 0
      await backend.close()
    },
  }
}
