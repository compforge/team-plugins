import { randomUUID } from 'node:crypto'
import type { MessageTrigger } from '../observation/events.js'

export interface Trace {
  depth: number
  counts: Map<string, number>
}

interface Loop {
  id: string
  from: string
  to: string
  topic?: string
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
  constructor(private emit: (action: 'warning' | 'stopped', loop: Loop) => void) {}

  /** @spec Skip only this automatic wakeup. Explicit Leader assignments start a fresh path.
   * @link docs/architecture.md#loop-guard
   */
  follow(parent: Trace | undefined, to: string, trigger: MessageTrigger): Trace | undefined {
    const { by: from, topic, postId } = trigger
    const edge = JSON.stringify([from, topic, to])
    const counts = new Map(parent?.counts)
    const repetitions = (counts.get(edge) ?? 0) + 1
    counts.set(edge, repetitions)
    const depth = (parent?.depth ?? 0) + 1
    const stop = repetitions >= 5 || depth >= 20
    if (stop || repetitions === 3) {
      const loop = { id: randomUUID(), from, to, topic, postId, repetitions, depth }
      this.emit(stop ? 'stopped' : 'warning', loop)
      if (stop) return
    }
    return { counts, depth }
  }
}
