import { glob, open } from 'node:fs/promises'
import { codexHome, readHarnessConfig } from '@compforge/teamwork'
import { join } from 'node:path'
import type { PlaybookEvent } from '@compforge/teamwork'

type Sample = { time: number; used: number; window?: number }
type Snapshot = { ino: number; offset: number; modified: number; samples: Sample[] }

function sample(line: Buffer): Sample | undefined {
  if (!line.includes('"token_count"')) return
  let record
  try {
    record = JSON.parse(line.toString())
  } catch {
    return
  }
  const event = record?.payload
  if (record?.type !== 'event_msg' || event?.type !== 'token_count') return
  const time = Date.parse(record.timestamp)
  const used = event.info?.last_token_usage?.total_tokens
  const window = event.info?.model_context_window
  if (!Number.isFinite(time) || !Number.isSafeInteger(used) || used < 0) return
  return { time, used, window: Number.isSafeInteger(window) && window > 0 ? window : undefined }
}

// @spec Keep only usage samples and a complete-line cursor. Never cache or return rollout text.
// @case id=partial-append,desc=refresh mid-record,expect=next refresh reads the complete sample once
// @link docs/observation.md#阅读时间线
async function readUsage(file: string, prior?: Snapshot): Promise<Snapshot> {
  const handle = await open(file, 'r')
  try {
    const { ino, size, mtimeMs: modified } = await handle.stat()
    if (
      prior &&
      (prior.ino !== ino ||
        size < prior.offset ||
        (size === prior.offset && modified !== prior.modified))
    )
      prior = undefined
    let offset = prior?.offset ?? 0
    const samples = prior?.samples ?? []
    if (size > offset) {
      const stream = handle.createReadStream({ start: offset, end: size - 1, autoClose: false })
      let cursor = offset
      const tail: Buffer[] = []
      const added: Sample[] = []
      for await (const chunk of stream) {
        const data: Buffer = chunk
        let start = 0
        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          const line = data.subarray(start, end)
          const point = sample(tail.length ? Buffer.concat([...tail, line]) : line)
          tail.length = 0
          offset = cursor + end + 1
          if (point) added.push(point)
          start = end + 1
        }
        if (start < data.length) tail.push(data.subarray(start))
        cursor += data.length
      }
      return { ino, modified, offset, samples: samples.concat(added) }
    }
    return { ino, modified, offset, samples }
  } finally {
    await handle.close()
  }
}

// The journal supplies opaque IDs only. Resolve directories from the local host config.
export async function codexHomes(file?: string) {
  const current = codexHome()
  const homes = new Map([[current.id, current.path]])
  try {
    const { harnesses } = await readHarnessConfig(file)
    for (const harness of harnesses.values()) {
      if (harness.type !== 'codex') continue
      const { id, path } = codexHome(harness.env)
      homes.set(id, path)
    }
  } catch {
    console.warn('Cannot load Teamwork harnesses. Only current Codex home will be inspected.')
  }
  return homes
}

function usageReader(home: string) {
  const dir = join(home, 'sessions')
  const files = new Map<string, string>()
  const cache = new Map<string, Snapshot>()
  let retry = 0
  return async (starts: Map<string, number>) => {
    // Resolve only IDs attested by this journal, never a client-supplied rollout path.
    if ([...starts.keys()].some((id) => !files.has(id) || (!files.get(id) && Date.now() >= retry))) {
      retry = Date.now() + 15000
      for (const id of starts.keys()) if (!files.has(id)) files.set(id, '')
      for await (const path of glob('????/??/??/rollout-*.jsonl', { cwd: dir })) {
        const id = /-([a-f0-9-]{36})\.jsonl$/.exec(path)?.[1]
        if (id && starts.has(id)) files.set(id, join(dir, path))
      }
    }
    const result = new Map<string, Sample[]>()
    for (const [id, start] of starts) {
      const file = files.get(id)
      if (!file) continue
      try {
        const snapshot = await readUsage(file, cache.get(id))
        cache.set(id, snapshot)
        const points = snapshot.samples.filter((p) => p.time >= start)
        if (points.length) result.set(id, points)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') console.warn('Codex context samples unavailable (%s)', code ?? 'unknown')
        files.set(id, '')
        retry = Date.now() + 15000
        cache.delete(id)
      }
    }
    return Object.fromEntries(result)
  }
}

/** @why The Leader MCP process can use a different Codex home from the Main thread.
 * @case id=main-other-home,desc=Main rollout is in another configured home,expect=its samples are displayed
 * @link docs/observation.md#上下文使用
 */
export function codexContext(homes: Map<string, string>) {
  const readers = new Map(Array.from(homes, ([id, path]) => [id, usageReader(path)]))
  const fallback = homes.keys().next().value
  return async (main: string, events: PlaybookEvent[]) => {
    if (!events.length) return {}
    const groups = new Map<string, Map<string, number>>()
    function include(home: string | undefined, id: string, time: string) {
      if (!home || !readers.has(home)) return
      const starts = groups.get(home) ?? new Map<string, number>()
      if (!starts.has(id)) starts.set(id, Date.parse(time))
      groups.set(home, starts)
    }
    const first = events.find((e) => e.type === 'playbook.activated')
    const mainHome = first?.codexHomeId ?? fallback
    const mainStart = events[0]!.time
    include(mainHome, main, mainStart)
    for (const e of events) {
      if (
        e.type === 'member.bound' &&
        e.session &&
        (e.backend === 'codex-app-server' || e.backend === 'codex')
      )
        include(e.codexHomeId ?? fallback, e.session, e.time)
    }
    const result: Record<string, Sample[]> = {}
    for (const [home, starts] of groups) Object.assign(result, await readers.get(home)!(starts))
    if (!result[main]) {
      const start = new Map([[main, Date.parse(mainStart)]])
      for (const [home, read] of readers) {
        if (home === mainHome) continue
        const points = (await read(start))[main]
        if (points) {
          result[main] = points
          break
        }
      }
    }
    return result
  }
}
