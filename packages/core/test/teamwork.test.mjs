import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { discover, loadTeam, TeamRun } from '../dist/index.js'

const example = {
  source: 'project',
  name: 'patch-review',
  description: '',
  directory: fileURLToPath(new URL('../../../examples/patch-review', import.meta.url)),
}
async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), 'teamwork-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}
async function setup(t, execute = async () => 'done', budget = 8, definition) {
  const calls = [],
    notices = []
  const team = definition ?? (await loadTeam(example))
  const run = new TeamRun(
    team,
    'Goal',
    {
      run: (role, input, signal) => {
        calls.push({ id: role.id, input, signal })
        return execute(role, input, signal)
      },
      notify: (text) => notices.push(text),
      log() {},
    },
    budget,
  )
  t.after(() => run.close())
  return { run, calls, notices }
}

test('catalog preserves both sources and validates members only on activation', async (t) => {
  const base = await folder(t)
  const home = join(base, 'home')
  for (const root of [base, home]) {
    const path = join(root, '.agents/teams')
    await mkdir(path, { recursive: true })
    await symlink(example.directory, join(path, example.name))
  }
  const bad = join(base, '.agents/teams/bad')
  await mkdir(join(bad, 'members'), { recursive: true })
  await writeFile(
    join(bad, 'TEAM.md'),
    '---\nname: bad\ndescription: demo\nmembers: [x]\n---\nInstructions',
  )
  await symlink(join(example.directory, 'TEAM.md'), join(bad, 'members/x.md'))
  const catalog = await discover(base, home)
  assert.deepEqual(catalog.errors, [])
  assert.deepEqual(
    catalog.entries.filter((e) => e.name === example.name).map((e) => e.source),
    ['project', 'user'],
  )
  assert.doesNotMatch(JSON.stringify(catalog), /Own the edits/)
  await assert.rejects(loadTeam(catalog.entries.find((e) => e.name === 'bad')), /members.*x.md.*escapes/)
})

test('plain 0.1 roles, warnings, malformed Teams and invalid subscriptions', async (t) => {
  const directory = await folder(t)
  const load = () => loadTeam({ ...example, directory })
  const define = (head, body = 'Instructions') =>
    writeFile(
      join(directory, 'TEAM.md'),
      '---\nname: patch-review\ndescription: demo\n' + head + '\n---\n' + body,
    )
  const valid = 'members: [writer]'
  for (const head of [
    'members: []',
    'members: [leader]',
    'members: [x,x]',
    valid + '\nspec: "2"',
    valid + '\nname: other',
    valid + '\nskills: [false]',
    valid + '\nboard: {read: [], write: [], subscribe: [changes.ready]}',
    valid + '\nboard: {read: [changes]}',
    valid + '\nboard: {read: [], write: [], admin: true}',
    valid + '\nboard: {read: [changes, changes], write: []}',
    valid + '\nboard: {read: [changes], write: [], subscribe: [changes.ready.now]}',
    valid + '\nboard: {read: [changes], write: [], subscribe: [changes.ready, changes.ready]}',
    valid + '\nboard: {read: [], write: ["*"]}',
  ]) {
    await define(head)
    await assert.rejects(load(), /TEAM.md/)
  }
  await define(valid, '   ')
  await assert.rejects(load(), /body/)
  await define(valid + '\nfuture: true')
  await assert.rejects(load(), /members.*writer.md/)
  await mkdir(join(directory, 'members'))
  await writeFile(
    join(directory, 'members/writer.md'),
    '---\ndescription: Write\nskills: [edit]\n---\nWrite a brief',
  )
  const team = await load()
  assert.match(team.warnings[0], /future/)
  assert.deepEqual(team.members.get('writer').skills, ['edit'])
  assert.deepEqual(team.leader.skills, [])
  for (const role of [team.leader, team.members.get('writer')])
    assert.deepEqual(role.board, { read: [], write: [], subscribe: [] })
  await define(valid + '\nboard: {read: [notes], write: [notes]}')
  const { run, calls } = await setup(t, undefined, 8, await load())
  const post = await run.board.post('leader', 'notes.private', 'draft')
  assert.throws(() => run.board.list('writer'), /cannot list/)
  await assert.rejects(run.board.read('writer', 'notes', post.id), /cannot read/)
  await assert.rejects(run.board.post('writer', 'notes.reply', 'text'), /cannot write/)
  assert.throws(() => run.board.subscribe('writer', 'notes.private', true), /cannot read/)
  run.delegate('writer', 'Prepare a draft')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['writer'],
  )
})

test('channel access is checked for reads, replies, subscriptions and writes', async (t) => {
  const team = await loadTeam(example)
  team.leader.board = { read: ['secret'], write: ['secret'], subscribe: [] }
  const { run, calls } = await setup(t, undefined, 8, team)
  const hidden = await run.board.post('leader', 'secret.note', 'private')
  await assert.rejects(run.board.read('reviewer', 'secret'), /cannot read/)
  await assert.rejects(run.board.read('developer', 'changes', hidden.id), /Thread not in channel/)
  await assert.rejects(
    run.board.post('developer', 'changes.ready', 'reply', hidden.id),
    /original channel/,
  )
  await assert.rejects(run.board.post('developer', 'reviews.approved', 'no'), /cannot write/)
  assert.throws(() => run.board.subscribe('developer', 'secret.note', true), /cannot read/)
  assert.deepEqual(run.board.list('reviewer').channels, ['changes', 'reviews'])
  assert.deepEqual(run.board.list('leader').channels, ['secret'])
  assert.equal(calls.length, 0)
})
test('topic filtering, dynamic subscriptions, thread replies and no self-wake', async (t) => {
  const team = await loadTeam(example)
  team.leader.board.write = ['changes']
  const { run, calls } = await setup(t, undefined, 8, team)
  const post = await run.board.post('developer', 'changes.draft', 'draft')
  await tick()
  assert.equal(calls.length, 0)
  run.board.subscribe('reviewer', 'changes.draft', true)
  await run.board.post('developer', 'changes.draft', 'draft update')
  await tick()
  run.board.subscribe('reviewer', 'changes.draft', false)
  await run.board.post('developer', 'changes.draft', 'update 2')
  run.board.subscribe('developer', 'changes.detail', true)
  await run.board.post('leader', 'changes.detail', 'decision', post.id)
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['reviewer', 'developer'],
  )
  const page = await run.board.read('developer', 'changes', post.id)

  assert.equal(page.messages[0].text, 'decision')
  assert.equal(page.root.text, 'draft')
})
test('Board grants are independent and subscribers receive each revision in their own activation', async (t) => {
  const team = await loadTeam(example)
  team.members.get('developer').board = { read: [], write: ['changes'], subscribe: [] }
  const gate = Promise.withResolvers()
  const { run, calls } = await setup(t, () => gate.promise, 8, team)
  const first = await run.board.post('developer', 'changes.ready', 'A')
  await tick()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].input.includes(first.id))
  assert.equal((await run.board.read('reviewer', 'changes', first.id)).root.text, 'A')
  await assert.rejects(run.board.read('developer', 'changes', first.id), /cannot read/)
  await assert.rejects(run.board.post('leader', 'changes.ready', 'denied'), /cannot write/)
  const second = await run.board.post('developer', 'changes.ready', 'B')
  const third = await run.board.post('developer', 'changes.ready', 'C')
  await tick()
  assert.equal(calls.length, 1)
  gate.resolve('done')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['reviewer', 'reviewer'],
  )
  assert.ok(calls[1].input.includes(second.id) && calls[1].input.includes(third.id))
  assert.doesNotMatch(calls[1].input, new RegExp(first.id))
  run.board.subscribe('reviewer', 'changes.draft', true)
  run.close()
  assert.throws(() => run.board.list('reviewer'), /abort/i)
  const other = await setup(t)
  assert.deepEqual(other.run.board.list('reviewer').subscriptions, ['changes.ready'])
  assert.deepEqual((await other.run.board.read('reviewer', 'changes')).messages, [])
})

test('one serial inbox per role, parallel roles and a single idle notice', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, notices } = await setup(t, () => gate.promise)
  run.delegate('developer', 'first')
  await tick()
  run.delegate('developer', 'second')
  run.delegate('developer', 'third')
  run.delegate('reviewer', 'independent')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['developer', 'reviewer'],
  )
  gate.resolve('result')
  await tick()
  assert.equal(calls.length, 3)
  assert.match(calls[2].input, /second.*\n.*third/)
  assert.equal(notices.length, 1)
  assert.match(notices[0], /idle/)
})
test('a question is scoped to one run, delivered once and answered once', async (t) => {
  const { run, calls, notices } = await setup(t)
  const other = await setup(t)
  const key = run.ask('reviewer', 'Which account?')
  await tick()
  assert.equal(notices.length, 1)
  assert.throws(() => other.run.answer(key, 'wrong team'), /Unknown/)
  run.answer(key, 'annual')
  assert.throws(() => run.answer(key, 'duplicate'), /already answered/)
  await tick()
  assert.equal(calls[0].id, 'reviewer')
  assert.match(calls[0].input, /annual/)
  assert.equal(other.calls.length, 0)
})
test('closing cancels work and suppresses late results', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, notices } = await setup(t, () => gate.promise)
  run.delegate('developer', 'edit')
  await tick()
  run.close()
  assert.equal(calls[0].signal.aborted, true)
  gate.resolve('late result')
  await tick()
  assert.deepEqual(notices, [])
  await assert.rejects(run.board.post('developer', 'changes.ready', 'late'), /abort/i)
})
test('failure and exhausted budget reach the Leader without an event loop', async (t) => {
  const { run, notices, calls } = await setup(
    t,
    async () => {
      throw new Error('lost session')
    },
    1,
  )
  run.delegate('developer', 'task')
  await tick()
  assert.match(notices[0], /lost session/)
  run.delegate('developer', 'another task')
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(run.status().paused, true)
  assert.match(notices[1], /budget exhausted/)
})
