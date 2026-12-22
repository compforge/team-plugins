import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, cp, rm, mkdir, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { discover, loadTeam, guidance, TeamRun } from '../dist/index.js'

const example = {
  source: 'project',
  name: 'patch-review',
  description: '',
  directory: fileURLToPath(new URL('../../examples/patch-review', import.meta.url)),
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

test('named members reuse their declaration, serialize independently and retain blocked inputs', async (t) => {
  const events = [],
    notices = [],
    calls = [],
    turns = []
  const team = await loadTeam(example)
  const run = new TeamRun(team, 'Goal', {
    run(role, input, signal, batchId, id) {
      const turn = Promise.withResolvers()
      calls.push({ id, role, input, batchId })
      turns.push(turn)
      return turn.promise
    },
    notify(text) {
      notices.push(text)
    },
    log() {},
    observe(event) {
      events.push(event)
    },
  })
  t.after(() => run.close())
  for (const label of ['', 'bad@label', 'x'.repeat(33), '../other', '-invalid'])
    assert.throws(() => run.delegate('developer', 'test', label), /instance/)
  assert.throws(() => run.delegate('leader', 'test', 'api'), /Unknown/)
  assert.throws(() => run.board.list('developer@api'), /Unknown/)
  const api = run.delegate('developer', 'A', 'api')
  const ui = run.delegate('developer', 'B', 'ui')
  await tick()
  assert.equal(calls[0].role, team.members.get('developer'))
  assert.deepEqual(
    calls.map((c) => c.id),
    [api, ui],
  )
  assert.deepEqual(run.board.list(ui).subscriptions, [])
  assert.throws(() => run.board.publish(ui, 'approve', { text: 'x' }), /cannot write/)
  run.delegate('developer', 'C', 'api')
  run.fault(api, 'stalled')
  turns[0].reject(new Error('stalled'))
  await tick()
  assert.match(notices.shift(), /failed/)
  assert.ok(run.busy)
  turns[1].resolve('ok')
  await tick()
  assert.match(notices.shift(), /No runnable work/)
  assert.equal(run.busy, false)
  assert.equal(run.status().remaining, 30)
  const fault = run.status().members.find((m) => m.id === api).fault
  run.recover(api, fault.id)
  await tick()
  assert.equal(calls.length, 3)
  assert.equal(calls[2].input, 'Leader assignment: C')
  turns[2].resolve('done')
  await tick()
  assert.equal(events.filter((e) => e.type === 'member.created').length, 2)
  assert.equal(events.filter((e) => e.type === 'member.failed').length, 1)
  assert.equal(run.status().remaining, 29)
  assert.match(notices.shift(), /All members are idle/)
})

test('catalog preserves both sources and validates members only on activation', async (t) => {
  const base = await folder(t)
  const home = join(base, 'home')
  for (const root of [base, home]) {
    const path = join(root, '.agents/teams')
    await mkdir(path, { recursive: true })
    await symlink(example.directory, join(path, example.name))
  }
  const bad = join(base, '.agents/teams/bad')
  await mkdir(join(bad, 'members/x'), { recursive: true })
  await writeFile(
    join(bad, 'TEAM.md'),
    '---\nname: bad\ndescription: demo\nmembers: [x]\n---\nInstructions',
  )
  await symlink(join(example.directory, 'TEAM.md'), join(bad, 'members/x/MEMBER.md'))
  const catalog = await discover(base, home)
  assert.deepEqual(catalog.errors, [])
  assert.deepEqual(
    catalog.entries.filter((e) => e.name === example.name).map((e) => e.source),
    ['project', 'user'],
  )
  assert.doesNotMatch(JSON.stringify(catalog), /Own the edits/)
  await assert.rejects(
    loadTeam(catalog.entries.find((e) => e.name === 'bad')),
    /members.*x.*MEMBER.md.*escapes/,
  )
})

test('plain 0.2 roles, warnings, malformed Teams and invalid subscriptions', async (t) => {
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
    valid + '\nboard: {}',
    valid + '\nsubscribe: [changes.ready, changes.ready]',
    valid + '\nsubscribe: [changes.ready.now]',
    valid + '\nspec: "0.1"',
  ]) {
    await define(head)
    await assert.rejects(load(), /TEAM.md/)
  }
  await define(valid, '   ')
  await assert.rejects(load(), /body/)
  await define(valid + '\nfuture: true')
  await assert.rejects(load(), /members.*writer.*MEMBER.md/)
  await mkdir(join(directory, 'members/writer'), { recursive: true })
  await writeFile(
    join(directory, 'members/writer/MEMBER.md'),
    '---\ndescription: Write\nskills: [edit]\n---\nWrite a brief',
  )
  const team = await load()
  assert.match(team.warnings[0], /future/)
  assert.deepEqual(team.members.get('writer').skills, ['edit'])
  assert.deepEqual(team.leader.skills, [])
  for (const role of [team.leader, team.members.get('writer')]) {
    assert.equal(role.writers.size, 0)
    assert.deepEqual(role.subscribe, [])
    assert.deepEqual(role.config, {})
  }
  const { run } = await setup(t, undefined, 8, team)
  run.bound('writer', 'test')
  assert.deepEqual(run.board.goals('writer'), [run.goal])
  assert.equal(run.board.members('writer')[0].id, 'writer')
  await define(valid + '\nsubscribe: [notes.created]')
  await assert.rejects(load(), /no writer for notes.created/)
})

test('validate local definitions, one writer per topic, authority and member configuration', async (t) => {
  const directory = await folder(t)
  await cp(example.directory, directory, { recursive: true })
  const load = () => loadTeam({ ...example, directory })
  const member = join(directory, 'members/developer')
  await mkdir(join(directory, 'authority'))
  await writeFile(join(directory, 'authority/consult.md'), 'Ask before publishing')
  await writeFile(join(member, 'config.json'), '{"profile":"fast","model":"small"}')
  const team = await load()
  assert.deepEqual(team.members.get('developer').config, { profile: 'fast', model: 'small' })
  const { run } = await setup(t, undefined, 8, team)
  for (const id of ['leader', 'reviewer', 'developer'])
    assert.match(guidance({ run, id }, ''), /Ask before publishing/)
  await writeFile(join(member, 'config.json'), '{"command":"untrusted"}')
  await assert.rejects(load(), /config.json.*command/)
  await writeFile(join(member, 'config.json'), '{}')
  const path = join(member, 'tools/another.md')
  for (const [topic, schema, pattern] of [
    ['changes.ready', 'type: object', /Duplicate writer/],
    ['changes.other', 'type: string', /object input/],
    ['changes.other', 'type: object, required: 1', /schema is invalid/],
    ['changes.other', 'type: object, $ref: "https:\/\/example.org/schema"', /Only local/],
  ]) {
    await writeFile(
      path,
      `---\nname: another\ndescription: extra\noperation: write\ntopic: ${topic}\ninput: {${schema}}\n---\nInstructions`,
    )
    await assert.rejects(load(), pattern)
  }
})

test('goals are private to one activation and only the Leader can replace or clear them', async (t) => {
  const { run, calls, notices } = await setup(t)
  const { board } = run
  const other = await setup(t)
  assert.deepEqual(board.goals('reviewer'), [run.goal])
  assert.throws(() => board.members('unknown'), /Unknown/)
  assert.throws(() => board.goals('unknown'), /Unknown/)
  assert.throws(() => board.updateGoals('developer', ['edit']), /Leader/)
  const next = ['verify', 'report']
  board.updateGoals('leader', next).pop()
  next.pop()
  board.goals('developer').pop()
  for (const invalid of ['edit', [null], ['edit', '  ']])
    assert.throws(() => board.updateGoals('leader', invalid), /Expected/)
  assert.deepEqual(board.goals('reviewer'), ['verify', 'report'])
  assert.equal(run.goal, 'Goal')
  assert.deepEqual(other.run.board.goals('leader'), ['Goal'])
  assert.deepEqual(board.updateGoals('leader', []), [])
  assert.deepEqual(board.goals('reviewer'), [])
  assert.deepEqual(board.list('leader').messages, [])
  assert.match(guidance({ run, id: 'leader' }, ''), /board_update_goals/)
  const instructions = guidance({ run, id: 'developer' }, '')
  assert.match(instructions, /board_members.*board_goals/)
  assert.doesNotMatch(instructions, /board_update_goals/)
  await tick()
  assert.deepEqual(calls, [])
  assert.deepEqual(notices, [])
  run.close()
  assert.throws(() => board.updateGoals('leader', []), /abort/i)
  assert.throws(() => board.goals('leader'), /abort/i)
  assert.throws(() => board.members('leader'), /abort/i)
})

test('read history without grants or side effects, reject unauthorized and invalid writes', async (t) => {
  const { run, calls } = await setup(t)
  const b = run.board
  assert.throws(() => b.publish('leader', 'approve', { text: 'forged' }), /cannot write/)
  for (const input of [{}, { text: '' }, { text: 'ok', topic: 'other' }])
    assert.throws(() => b.publish('developer', 'submit-change', input))
  assert.deepEqual(b.list('leader').messages, [])
  const post = b.publish('reviewer', 'approve', { text: 'Original wording' })
  post.input.text = 'changed'
  const result = b.list('leader', undefined, undefined, 'original')
  assert.equal(result.messages[0].input.text, 'Original wording')
  assert.deepEqual(b.read('developer', post.id), result.messages[0])
  for (let i = 0; i < 30; i++) b.publish('reviewer', 'approve', { text: 'item ' + i })
  const first = b.list('leader')
  assert.equal(first.messages.length, 30)
  assert.equal(b.list('developer', undefined, first.cursor).messages.length, 1)
  await tick()
  assert.deepEqual(calls, [])
  const other = await setup(t)
  assert.throws(() => other.run.board.read('leader', post.id), /Unknown/)
  assert.throws(() => other.run.board.list('leader', undefined, first.cursor), /cursor/)
})

test('only exact subscribers wake and busy members keep every message reference', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls } = await setup(t, () => gate.promise)
  const publish = (text) => run.board.publish('developer', 'submit-change', { text })
  const first = publish('A')
  await tick()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].input.includes(first.id))
  assert.equal(run.board.read('reviewer', first.id).input.text, 'A')
  const second = publish('B'),
    third = publish('C')
  await tick()
  assert.equal(calls.length, 1)
  gate.resolve('done')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['reviewer', 'reviewer'],
  )
  assert.ok(calls[1].input.includes(second.id) && calls[1].input.includes(third.id))
  assert.ok(!calls[1].input.includes(first.id))
  run.close()
  assert.throws(() => run.board.list('reviewer'), /abort/i)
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
  assert.throws(() => run.board.publish('developer', 'submit-change', { text: 'late' }), /abort/i)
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

test('an author subscribed to its own topic stays idle and reading does not subscribe', async (t) => {
  const team = await loadTeam(example)
  team.members.get('reviewer').subscribe.push('reviews.approved')
  const { run, calls, notices } = await setup(t, undefined, 8, team)
  const first = run.board.publish('reviewer', 'approve', { text: 'first' })
  run.board.read('leader', first.id)
  run.board.publish('reviewer', 'approve', { text: 'second' })
  await tick()
  assert.deepEqual(calls, [])
  assert.deepEqual(notices, [])
})
