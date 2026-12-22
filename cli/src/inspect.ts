import { inspectorAssets } from './assets.js'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { listBoards, readBoard, readEvents, sessions, summarize } from '@compforge/teamwork'

async function describe(harness: string, session: string) {
  const { events, skipped } = await readEvents(harness, session)
  const runs = summarize(events).map((run) => ({
    session,
    playbook: run.playbook,
    activationId: run.activationId,
    started: run.started,
    updated: run.updated,
    status: run.closed ? 'Closed' : 'No close recorded',
    posts: run.posts,
    dispatches: run.dispatches,
    members: run.roster.length,
    declared: new Set(
      run.roles.filter((r) => r.id !== 'main' && r.id !== 'leader').map((r) => r.role ?? r.id),
    ).size,
  }))
  return { runs, skipped }
}

// Poll file stamps. Only changed sessions need to be summarized again.
// The catalog never holds Board payloads or member results.
function catalog(harness: string) {
  const cache = new Map<string, { stamp: string; summary: Awaited<ReturnType<typeof describe>> }>()
  return async () => {
    const rows = await sessions(harness)
    const ids = new Set(rows.map((r) => r.session))
    for (const key of cache.keys()) if (!ids.has(key)) cache.delete(key)
    const result = []
    for (const row of rows) {
      const cached = cache.get(row.session)
      if (cached?.stamp !== row.updated) {
        try {
          cache.set(row.session, { stamp: row.updated, summary: await describe(harness, row.session) })
        } catch {
          result.push({ ...row, unavailable: true, runs: [] })
          continue
        }
      }
      result.push({ ...row, ...cache.get(row.session)!.summary })
    }
    return result
  }
}

export async function inspect(harness: string, session?: string) {
  const list = catalog(harness)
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
            boards: listBoards(harness),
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
