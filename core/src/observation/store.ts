import { appendFile, mkdir, open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PlaybookEvent } from './events.js'

const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,159}$/
const root = () => join(homedir(), '.teamwork', 'sessions')
function path(...ids: string[]) {
  if (ids.some((id) => !segment.test(id))) throw new Error('Invalid session identifier')
  return join(root(), ...ids)
}

function redact(key: string, value: unknown) {
  if (
    /token|password|credential|secret|authorization|api[-_]?key|invitation|cookie|private[-_]?key/i.test(
      key,
    )
  )
    return '[redacted]'
  return typeof value === 'string' ? redactText(value) : value
}

function redactText(value: string) {
  return value
    .replace(/tw-[a-zA-Z0-9]{6}\.[a-f0-9-]{36}/g, '[invitation]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
}

/** @why Mask the whole assignment value, including any Bearer prefix and escaped quotes.
 * An empty assignment must not consume the next credential's key.
 */
const promptKey =
  /\b(?:\w+_)?(?:api[-_]?key|secret[-_]?access[-_]?key|(?:access|refresh)[-_]?token|token|password|secret)/
const assignment = String.raw`${promptKey.source}\s*[:=]`
const quotedAssignment = String.raw`(?:"${promptKey.source}"|'${promptKey.source}')\s*[:=]`
// A bare key needs a separator. A quoted key must close before the assignment operator.
const nextKey = String.raw`(?:[\s[{]+${assignment}|[\s[{]*${quotedAssignment})`
const quotedValue = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/
// Keep punctuation inside a password unless it ends a word or separates credentials.
const bareValue = String.raw`(?:\\.|[^\s,;\\&]|[,;&](?!\s|$|${assignment}|${nextKey}))+`
const promptCredential = new RegExp(
  String.raw`(${promptKey.source}["']?\s*[:=](?!${nextKey})\s*)(?:bearer\s+)?(?:${quotedValue.source}|${bareValue})`,
  'gis',
)

// Board history and the journal both retain coverage reasons.
export function redactFreeText(text: string) {
  return redactText(text.replace(promptCredential, '$1[redacted]'))
}

/** @spec Observation never gates scheduling. Serialize appends in emission order and drain at exit.
 * @link docs/observation.md
 */
export function journal(harness: string, session: string, mode = process.env.TEAMWORK_OBSERVATION) {
  let tail = Promise.resolve()
  let initialized = false
  let stopped = mode === 'off'
  const failed = (error: unknown) => {
    if (!stopped) console.error('Teamwork observation disabled', harness, session, String(error))
    stopped = true
  }
  return {
    record(event: PlaybookEvent) {
      if (stopped) return
      try {
        const line =
          JSON.stringify(event, (key, value) => {
            const reason = event.type === 'main.cover' && key === 'reason'
            if (mode === 'metadata' && (key === 'input' || key === 'detail' || reason)) return undefined
            if (
              (reason || (event.type === 'user.input' && key === 'input')) &&
              typeof value === 'string'
            )
              return redactFreeText(value)
            return redact(key, value)
          }) + '\n'
        tail = tail
          .then(async () => {
            if (stopped) return
            const dir = path(harness, session)
            if (!initialized) {
              await mkdir(dir, { recursive: true, mode: 0o700 })
              initialized = true
            }
            await appendFile(join(dir, 'events.jsonl'), line, { mode: 0o600 })
          })
          .catch(failed)
      } catch (error) {
        failed(error)
      }
    },
    flush: () => tail,
  }
}

export async function sessions(harness: string) {
  const dir = path(harness)
  const dirs = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const found = []
  for (const d of dirs) {
    if (!d.isDirectory() || !segment.test(d.name)) continue
    const file = await stat(join(dir, d.name, 'events.jsonl')).catch(() => undefined)
    if (file?.isFile()) found.push({ session: d.name, updated: file.mtime.toISOString() })
  }
  return found.sort((a, b) => b.updated.localeCompare(a.updated))
}

export async function readEvents(harness: string, session: string, offset = 0) {
  const file = join(path(harness, session), 'events.jsonl')
  const handle = await open(file, 'r')
  let data: Buffer
  try {
    const size = (await handle.stat()).size
    if (offset > size) offset = 0
    const bytes = Buffer.alloc(size - offset)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
    data = bytes.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
  const end = data.lastIndexOf(10) + 1
  const events: PlaybookEvent[] = []
  let skipped = 0
  // A live append may end mid-record. Retry its suffix on the next refresh.
  for (const line of data.toString('utf8', 0, end).split('\n').slice(0, -1)) {
    try {
      const e = JSON.parse(line)
      if (typeof e?.type !== 'string' || !e.id || !e.activationId || !e.time) skipped++
      else events.push(e)
    } catch {
      skipped++
    }
  }
  return { events, skipped, offset: offset + end }
}
