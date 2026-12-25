import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { codexContext, codexHomes } from '../dist/codex-context.js'
import { contextRows, contextSeries } from '../web/views.js'

const stamp = (n) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString()
const binding = (session, role = 'editor', backend = 'codex') => ({
  type: 'member.bound',
  time: stamp(3),
  role,
  session,
  backend,
})

test('Timeline reads only usage from recorded Codex bindings and resumes at a complete line', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'context-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const folder = join(home, 'sessions', '2026', '12', '01')
  await mkdir(folder, { recursive: true })
  const file = (id) => join(folder, 'rollout-2026-12-01T00-00-00-' + id + '.jsonl')
  const usage = (n, used, window) =>
    JSON.stringify({
      timestamp: stamp(n),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { total_tokens: used },
          total_token_usage: { total_tokens: 900000 },
          model_context_window: window,
          other: 'private',
        },
      },
    }) + '\n'
  const [main, child, other] = [randomUUID(), randomUUID(), randomUUID()]
  const events = [{ time: stamp(1) }, binding(child), binding(other, 'editor', 'acp')]
  const context = codexContext(new Map([['main', home]]))
  const partial = usage(5, 20, 400)
  await writeFile(file(main), usage(0, 50) + 'bad\n' + usage(2, 75, 400) + partial.slice(0, 50))
  await writeFile(file(child), 'x'.repeat(130000) + '\n' + usage(2, 22) + usage(4, -5) + usage(4, 35))
  await writeFile(file(other), usage(6, 60))
  const first = {
    [main]: [{ time: Date.parse(stamp(2)), used: 75, window: 400 }],
    [child]: [{ time: Date.parse(stamp(4)), used: 35, window: undefined }],
  }
  assert.deepEqual(await context(main, events), first)
  await appendFile(file(main), partial.slice(50))
  const next = await context(main, events)
  assert.deepEqual(next[main], [...first[main], { time: Date.parse(stamp(5)), used: 20, window: 400 }])
  assert.deepEqual(await context(main, events), next)
  await rename(file(other), file(child))
  assert.deepEqual(
    (await context(main, events))[child].map((p) => p.used),
    [60],
  )
  await rm(file(child))
  assert.deepEqual(await context(main, events), { [main]: next[main] })
})

test('Context keeps one Main trace and separates replacements and same-name members across Playbooks', () => {
  const groups = [
    { playbook: 'a', main: 'main', events: [binding('old'), binding('old'), binding('new')] },
    { playbook: 'b', main: 'main', events: [binding('two')] },
  ]
  const label = (g, id) => g.playbook + '/' + id
  const series = (person) =>
    contextSeries(groups, label, 'root', { root: [], old: [], new: [] }, person).map((s) => [
      s.name,
      s.session,
    ])
  assert.deepEqual(series(), [
    ['Main', 'root'],
    ['a/editor', 'old'],
    ['a/editor', 'new'],
    ['b/editor', 'two'],
  ])
  assert.deepEqual(series('a/editor'), [
    ['a/editor', 'old'],
    ['a/editor', 'new'],
  ])
  assert.deepEqual(series('b/main'), [['Main', 'root']])
  assert.deepEqual(contextSeries(groups, label, 'root', undefined), [])
})

test('Context rows use only samples in range and retain separate traces when the range changes', () => {
  const groups = [{ main: 'main', events: [binding('old'), binding('new'), binding('empty', 'other')] }]
  const lines = contextSeries(groups, (_, id) => id, 'root', {
    root: [{ time: 9, used: 900 }],
    old: [
      { time: 8, used: 800 },
      { time: 10, used: 10 },
    ],
    new: [
      { time: 20, used: 20 },
      { time: 21, used: 210 },
    ],
  })
  const { rows, peak } = contextRows(lines, { from: 10, to: 20 })
  assert.deepEqual([...rows.keys()], ['editor'])
  assert.deepEqual(
    rows.get('editor').map((s) => [s.session, s.points]),
    [
      ['old', [{ time: 10, used: 10 }]],
      ['new', [{ time: 20, used: 20 }]],
    ],
  )
  assert.equal(peak, 20)
  assert.equal(contextRows(lines, { from: 11, to: 19 }).rows.size, 0)
  const restored = contextRows(lines, { from: 8, to: 21 })
  assert.deepEqual([...restored.rows.keys()], ['Main', 'editor'])
  assert.equal(restored.peak, 900)
  assert.deepEqual(
    restored.rows.get('editor').map((s) => s.points.length),
    [2, 2],
  )
})

test('Inspector resolves journal home IDs against configured Codex homes only', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'context-homes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'config.json')
  const first = join(root, 'first'),
    second = join(root, 'second')
  await writeFile(
    config,
    JSON.stringify({
      harnesses: [first, second].map((home, i) => ({
        name: 'host' + i,
        type: 'codex',
        env: { CODEX_HOME: home },
      })),
    }),
  )
  const homes = await codexHomes(config)
  const homeId = (path) => [...homes].find(([, p]) => p === path)[0]
  const main = randomUUID(),
    mainInOtherHome = randomUUID(),
    child = randomUUID(),
    unknown = randomUUID()
  for (const [home, used] of [
    [first, 111],
    [second, 222],
  ]) {
    const dir = join(home, 'sessions', '2026', '12', '01')
    await mkdir(dir, { recursive: true })
    const threads = home === second ? [main, child, unknown, mainInOtherHome] : [main, child, unknown]
    for (const id of threads)
      await writeFile(
        join(dir, 'rollout-ts-' + id + '.jsonl'),
        JSON.stringify({
          timestamp: stamp(5),
          type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used } } },
        }) + '\n',
      )
  }
  const events = [
    { type: 'playbook.activated', time: stamp(1), codexHomeId: homeId(first) },
    { ...binding(child, 'editor', 'codex-app-server'), codexHomeId: homeId(second) },
    { ...binding(unknown, 'other', 'codex-app-server'), codexHomeId: second },
  ]
  const readContext = codexContext(homes)
  const context = await readContext(main, events)
  assert.equal(context[main][0].used, 111)
  assert.equal(context[child][0].used, 222)
  assert.equal(context[unknown], undefined)
  assert.ok(!JSON.stringify(context).includes(root))
  assert.equal((await readContext(mainInOtherHome, events))[mainInOtherHome]?.[0]?.used, 222)
})
