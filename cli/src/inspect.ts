import { boardPosts } from './board.js'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { readEvents, sessions, summarize } from '@compforge/teamwork'

async function describe(session: string) {
  const { events, skipped } = await readEvents('codex', session)
  const runs = summarize(events).map((run) => ({
    session,
    team: run.team,
    activationId: run.activationId,
    started: run.started,
    updated: run.updated,
    status: run.closed ? 'Closed' : run.paused ? 'Paused' : 'No close recorded',
    posts: run.posts,
    dispatches: run.dispatches,
    members: run.roles.filter((r) => r.id !== 'leader' && (r.backend || r.dispatched)).length,
    declared: run.roles.filter((r) => r.id !== 'leader').length,
  }))
  return { runs, skipped }
}

// Poll file stamps. Only changed sessions need to be summarized again.
// The catalog never holds Board payloads or member results.
function catalog() {
  const cache = new Map<string, { stamp: string; summary: Awaited<ReturnType<typeof describe>> }>()
  return async () => {
    const rows = await sessions('codex')
    const ids = new Set(rows.map((r) => r.session))
    for (const key of cache.keys()) if (!ids.has(key)) cache.delete(key)
    const result = []
    for (const row of rows) {
      const cached = cache.get(row.session)
      if (cached?.stamp !== row.updated) {
        try {
          cache.set(row.session, { stamp: row.updated, summary: await describe(row.session) })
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

export async function inspect(session?: string) {
  if (session) await readEvents('codex', session)
  const list = catalog()
  const prefix = '/' + randomUUID() + '/'
  const assets = new Map<string, string>()
  for (const name of ['index.html', 'app.js', 'views.js', 'feed.js', 'ui.js', 'style.css']) {
    assets.set(name, await readFile(new URL('../web/' + name, import.meta.url), 'utf8'))
  }
  assets.set('board.js', await readFile(new URL('./board.js', import.meta.url), 'utf8'))
  assets.set('marked.js', await readFile(new URL(import.meta.resolve('marked')), 'utf8'))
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
      if (route === 'sessions') res.end(JSON.stringify({ selected: session, sessions: await list() }))
      else if (route.startsWith('posts/')) {
        const thread = route.slice(6)
        const { events } = await readEvents('codex', thread)
        res.end(JSON.stringify(boardPosts(thread, events, summarize(events))))
      } else if (route.startsWith('events/')) {
        const data = await readEvents('codex', route.slice(7))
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
  console.log('Teamwork Inspector  http://' + host + prefix)
}
