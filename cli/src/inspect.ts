import { inspectorAssets } from './assets.js'
import { codexSessionNames } from './codex-names.js'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { codexContext } from './codex-context.js'
import { listBoards, readBoard, readEvents, sessions, summarize } from '@compforge/teamwork'

async function describe(harness: string, session: string) {
  const { events, skipped } = await readEvents(harness, session)
  const runs = summarize(events).map((run) => ({
    playbook: run.playbook,
    activationId: run.activationId,
    updated: run.updated,
    members: run.roster.map((m) => m.id),
    posts: run.posts,
  }))
  return { runs, skipped }
}

function counts(harness: string, session: string, playbook: string) {
  const { members, goals, messages } = readBoard(harness, session, playbook)
  return { members: members.length, goals: goals.length, messages: messages.length }
}

type BoardRow = ReturnType<typeof listBoards>[number] &
  Partial<ReturnType<typeof counts>> & { unavailable?: boolean }
type SessionRow = Awaited<ReturnType<typeof describe>> & {
  session: string
  name?: string
  updated: string
  recorded: boolean
  unavailable?: boolean
  boards: BoardRow[]
}

// @spec A Main Session is discoverable from either source. Cache counts, never message bodies.
// @case id=board-only,desc=recording disabled,expect=one session even with several Boards
// @link docs/observation.md#main-sessions
function catalog(harness: string) {
  const resolveNames = harness === 'codex' ? codexSessionNames() : undefined
  const cache = new Map<string, { stamp: string; summary: Awaited<ReturnType<typeof describe>> }>()
  const boards = new Map<string, BoardRow>()
  return async () => {
    const rows = await sessions(harness)
    const index = new Map<string, SessionRow>()
    const ids = new Set(rows.map((r) => r.session))
    for (const key of cache.keys()) if (!ids.has(key)) cache.delete(key)
    for (const row of rows) {
      const record: SessionRow = { ...row, recorded: true, runs: [], boards: [], skipped: 0 }
      index.set(row.session, record)
      try {
        if (cache.get(row.session)?.stamp !== row.updated)
          cache.set(row.session, { stamp: row.updated, summary: await describe(harness, row.session) })
        Object.assign(record, cache.get(row.session)!.summary)
      } catch {
        record.unavailable = true
      }
    }
    const stale = new Set(boards.keys())
    for (const info of listBoards(harness)) {
      const { session, playbook, updated } = info
      const key = session + '/' + playbook
      stale.delete(key)
      let board = boards.get(key)
      if (!board || board.updated !== updated || board.activationId !== info.activationId) {
        try {
          board = { ...info, ...counts(harness, session, playbook) }
          boards.set(key, board)
        } catch {
          board = { ...info, unavailable: true }
        }
      }
      const record: SessionRow = index.get(session) ?? {
        session,
        updated,
        recorded: false,
        runs: [],
        boards: [],
        skipped: 0,
      }
      record.boards.push(board)
      if (updated > record.updated) record.updated = updated
      index.set(session, record)
    }
    for (const key of stale) boards.delete(key)
    if (resolveNames && index.size) {
      const names = await resolveNames(new Set(index.keys()))
      if (names) for (const row of index.values()) row.name = names.get(row.session)
    }
    return [...index.values()].sort((a, b) => b.updated.localeCompare(a.updated))
  }
}

export async function inspect(harness: string, session?: string) {
  const list = catalog(harness)
  const context = harness === 'codex' ? codexContext() : undefined
  const prefix = '/' + randomUUID() + '/'
  const assets = await inspectorAssets()
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    const deny = () => res.writeHead(404).end()
    if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(prefix)) return deny()
    const route = req.url.slice(prefix.length) || 'index.html'
    if (assets.has(route)) {
      res.setHeader(
        'Content-Type',
        (route.endsWith('.js') ? 'text/javascript' : route === 'style.css' ? 'text/css' : 'text/html') +
          '; charset=utf-8',
      )
      res.end(assets.get(route))
      return
    }
    try {
      res.setHeader('Content-Type', 'application/json')
      if (route === 'sessions') {
        res.end(
          JSON.stringify({
            harness,
            selected: session,
            sessions: await list(),
          }),
        )
      } else if (route.startsWith('boards/')) {
        const parts = route.split('/')
        if (parts.length !== 3) return deny()
        res.end(
          JSON.stringify(
            readBoard(harness, decodeURIComponent(parts[1]!), decodeURIComponent(parts[2]!)),
          ),
        )
      } else if (context && route.startsWith('context/')) {
        const main = route.slice('context/'.length)
        const { events } = await readEvents(harness, main)
        res.end(JSON.stringify(await context(main, events)))
      } else if (route.startsWith('events/')) {
        const data = await readEvents(harness, route.slice(7))
        res.end(JSON.stringify({ ...data, runs: summarize(data.events) }))
      } else deny()
    } catch {
      deny()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Inspector did not start')
  const host = '127.0.0.1:' + address.port
  return 'http://' + host + prefix
}
