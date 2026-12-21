import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { journal } from '@compforge/teamwork'

test('CLI and the loopback inspector share the same live history', { timeout: 10000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'teamwork-inspector-'))
  const home = process.env.HOME
  process.env.HOME = cwd
  t.after(async () => {
    process.env.HOME = home
    await rm(cwd, { recursive: true, force: true })
  })
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
  const log = journal('codex', 'thread', 'full')
  const base = { time: new Date().toISOString(), activationId: 'first' }
  log.record({ ...base, id: 'one', type: 'team.activated', team: 'example', roles: [], budget: 3 })
  await log.flush()
  assert.match(run('sessions').stdout, /thread/)
  assert.equal(JSON.parse(run('stats', 'thread').stdout).runs[0].remaining, 3)
  assert.equal(run('stats', '../thread').status, 1)

  const child = spawn(process.execPath, [cli, 'inspect', 'thread'], { cwd })
  t.after(() => child.kill())
  const [message] = await once(child.stdout, 'data')
  const url = String(message).match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)[0]
  const get = (path) => fetch(new URL(path, url))
  assert.equal((await get('/sessions')).status, 404)
  assert.equal((await fetch(url, { method: 'POST' })).status, 404)
  assert.equal((await get('events/..%2Fthread')).status, 404)
  assert.equal((await get('')).headers.get('cache-control'), 'no-store')
  assert.match(await (await get('')).text(), /Teamwork Inspector/)
  assert.equal((await get('app.js')).status, 200)
  const current = async () => (await get('events/thread')).json()
  assert.equal((await current()).runs[0].posts, 0)
  log.record({
    ...base,
    id: 'two',
    type: 'board.published',
    role: 'leader',
    topic: 'requests.recorded',
    postId: 'p',
    subscribers: [],
    input: { task: 'abc' },
  })
  await log.flush()
  assert.equal((await current()).runs[0].posts, 1)
})
