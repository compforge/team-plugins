import { randomUUID } from 'node:crypto'
import type { Trigger } from '../observation/events.js'
import { PlaybookError } from '../errors.js'

type Subscription = Extract<Trigger, { kind: 'subscription' }>
export interface Trace {
  depth: number
  counts: Map<string, number>
}

interface Loop {
  id: string
  from: string
  to: string
  topic: string
  postId: string
  repetitions: number
  depth: number
}

/**
 * @spec Only automatic edges extend a path. A fan-in inherits the maximum depth and repetitions of its inputs, never their sum.
 * @case id=parallel-requests,desc=`independent work takes the same route`,expect=`no accumulated penalty`
 * @link docs/architecture.md#loop-guard
 */
export function ancestry(batch: { trace?: Trace }[]): Trace | undefined {
  let merged: Trace | undefined
  for (const { trace } of batch) {
    if (!trace) continue
    merged ??= { depth: 0, counts: new Map() }
    merged.depth = Math.max(merged.depth, trace.depth)
    for (const [edge, n] of trace.counts)
      merged.counts.set(edge, Math.max(n, merged.counts.get(edge) ?? 0))
  }
  return merged
}

export class LoopGuard {
  private held = new Map<string, { loop: Loop; trigger: Subscription; hint: string }>()
  constructor(
    private emit: (action: 'warning' | 'paused' | 'resumed' | 'stopped', loop: Loop) => void,
  ) {}

  pending() {
    return Array.from(this.held.values(), ({ loop }) => ({ ...loop }))
  }

  follow(parent: Trace | undefined, to: string, trigger: Subscription, hint: string): Trace | undefined {
    const { by: from, topic, postId } = trigger
    const edge = JSON.stringify([from, topic, to])
    const counts = new Map(parent?.counts)
    const repetitions = (counts.get(edge) ?? 0) + 1
    counts.set(edge, repetitions)
    const depth = (parent?.depth ?? 0) + 1
    const pause = repetitions >= 5 || depth >= 20
    if (pause || repetitions === 3) {
      const loop = { id: randomUUID(), from, to, topic, postId, repetitions, depth }
      if (pause) this.held.set(loop.id, { loop, trigger, hint })
      this.emit(pause ? 'paused' : 'warning', loop)
      if (pause) return
    }
    return { counts, depth }
  }

  resolve(id: string, action: 'resume' | 'stop') {
    const pending = this.held.get(id)
    if (!pending) throw PlaybookError.unknownLoop(id)
    if (action !== 'resume' && action !== 'stop') throw new Error('Expected resume or stop')
    this.held.delete(id)
    this.emit(action === 'resume' ? 'resumed' : 'stopped', pending.loop)
    return action === 'resume' ? pending : undefined
  }
}
