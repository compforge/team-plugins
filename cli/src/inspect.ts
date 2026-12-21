import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { readEvents, sessions, summarize } from '@compforge/teamwork'

export async function inspect(session?: string) {
  if (session) await readEvents('codex', session)
  const prefix = '/' + randomUUID() + '/'
  const assets = new Map<string, string>()
  for (const name of ['index.html', 'app.js', 'style.css']) {
    assets.set(name, await readFile(new URL('../web/' + name, import.meta.url), 'utf8'))
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    const deny = () => res.writeHead(404).end()
    if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(prefix)) return deny()
    const route = req.url.slice(prefix.length) || 'index.html'
    if (assets.has(route)) {
      res.setHeader(
        'Content-Type',
        (route === 'app.js' ? 'text/javascript' : route === 'style.css' ? 'text/css' : 'text/html') +
          '; charset=utf-8',
      )
      res.end(assets.get(route))
      return
    }
    try {
      res.setHeader('Content-Type', 'application/json')
      if (route === 'sessions')
        res.end(JSON.stringify({ selected: session, sessions: await sessions('codex') }))
      else if (route.startsWith('events/')) {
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
