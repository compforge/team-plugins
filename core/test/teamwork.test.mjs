import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, cp, rm, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import {
  discover,
  loadPlaybook,
  delegationDisabled,
  guidance,
  PlaybookError,
  PlaybookRun,
  executionConfig,
  roleConfig,
  summarize,
} from '../dist/index.js'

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
async function setup(t, execute = async () => 'done', definition) {
  const calls = [],
    events = [],
    notices = []
  const playbook = definition ?? (await loadPlaybook(example))
  const run = new PlaybookRun(playbook, 'Goal', {
    run: (role, input, signal, batch, id) => {
      calls.push({ id, input, signal })
      return execute(role, input, signal)
    },
    observe: (event) => events.push(event),
    notify: (text) => notices.push(text),
    log() {},
  })
  t.after(() => run.close())
  async function assign(...roles) {
    for (const role of roles) run.delegate(role, 'Initial assignment', role)
    await tick()
    calls.length = notices.length = 0
  }
  return { run, calls, events, notices, assign }
}

test('named members reuse their declaration, serialize independently and retain blocked inputs', async (t) => {
  const events = [],
    notices = [],
    calls = [],
    turns = []
  const playbook = await loadPlaybook(example)
  const run = new PlaybookRun(playbook, 'Goal', {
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
  for (const label of [undefined, null, 42, '', 'bad@label', 'x'.repeat(33), '../other', '-invalid'])
    assert.throws(() => run.delegate('developer', 'test', label), /member name/)
  assert.throws(() => run.delegate('leader', 'test', 'api'), /Unknown/)
  assert.throws(() => run.board.list('developer@api'), /Unknown/)
  const api = run.delegate('developer', 'A', 'api')
  const ui = run.delegate('developer', 'B', 'ui')
  await tick()
  assert.equal(calls[0].role, playbook.roles.get('developer'))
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
  const fault = run.status().members.find((m) => m.id === api).fault
  run.recover(api, fault.id)
  await tick()
  assert.equal(calls.length, 3)
  assert.equal(calls[2].input, 'Leader assignment: C')
  turns[2].resolve('done')
  await tick()
  assert.equal(events.filter((e) => e.type === 'member.created').length, 2)
  assert.equal(events.filter((e) => e.type === 'member.failed').length, 1)
  assert.match(notices.shift(), /All members are idle/)
})

test('execution overrides cannot set role limits', () => {
  const execution = { harness: 'fast', model: 'model-a' }
  assert.throws(() => roleConfig({ profile: 'fast' }), /Unknown execution config field profile/)
  assert.throws(() => executionConfig({ harness: '  ' }), /harness/)
  assert.deepEqual(executionConfig(execution), execution)
  assert.deepEqual(roleConfig(execution), execution)
  for (const maxMembers of [0, 1, 2, Number.MAX_SAFE_INTEGER]) {
    const config = { ...execution, maxMembers }
    assert.deepEqual(roleConfig(config), config)
    assert.throws(() => executionConfig(config), /maxMembers/)
  }
  for (const maxMembers of [
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    Infinity,
    NaN,
    '1',
    true,
    null,
    undefined,
  ])
    assert.throws(() => roleConfig({ maxMembers }), /non-negative safe integer.*maxMembers/)
  assert.throws(() => roleConfig({ maxMembers: 1, model: '' }), /model/)
  assert.throws(() => roleConfig({ maxMembers: 1, command: 'invalid' }), /command/)
})

test('optional Playbook config validates both limits and changes the recorded definition', async (t) => {
  const directory = await folder(t)
  await cp(example.directory, directory, { recursive: true })
  const file = join(directory, 'config.json')
  const load = () => loadPlaybook({ ...example, directory })
  const baseline = await load()
  assert.deepEqual(baseline.config, {})
  const { events } = await setup(t, undefined, baseline)
  for (const config of [
    {},
    { maxGoals: 1 },
    { maxGoals: 3, maxMembers: 0 },
    { maxMembers: 0 },
    { maxMembers: Number.MAX_SAFE_INTEGER },
  ]) {
    await writeFile(file, JSON.stringify(config))
    const playbook = await load()
    assert.deepEqual(playbook.config, config)
    assert.deepEqual(playbook.leader.config, {})
    const { run, events: recorded } = await setup(t, undefined, playbook)
    const [summary] = summarize(recorded)
    assert.equal(summary.maxMembers, config.maxMembers)
    assert.equal(run.status().maxMembers, config.maxMembers)
    assert.equal(run.status().maxGoals, config.maxGoals ?? 5)
    assert.equal(summary.specHash === events[0].specHash, !Object.keys(config).length)
  }
  for (const invalid of [
    'null',
    '[]',
    '{',
    '{"model":"x"}',
    '{"harness":"x"}',
    '{"maxGoals":0}',
    '{"maxGoals":-1}',
    '{"maxGoals":1.5}',
    '{"maxGoals":"3"}',
    '{"maxGoals":9007199254740992}',
    '{"maxMembers":1,"other":true}',
    '{"maxMembers":-1}',
    '{"maxMembers":0.5}',
    '{"maxMembers":9007199254740992}',
    '{"maxMembers":"1"}',
  ]) {
    await writeFile(file, invalid)
    await assert.rejects(load(), /config.json/)
  }
})

test('one slot lasts from enqueue through idle, fault, answer and session replacement', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.config.maxMembers = 1
  playbook.roles.get('developer').config.maxMembers = 1
  const { run, calls, events } = await setup(t, undefined, playbook)
  const instructions = guidance({ run, id: 'main' }, '')
  assert.match(instructions, /Delegate specialist work by default, including simple edits/)
  assert.match(instructions, /playbook_cover.*only when delegation is unavailable/)
  assert.match(instructions, /developer.*maxMembers=1/)
  assert.match(guidance({ run, id: 'main' }, ''), /Playbook maxMembers=1/)
  assert.throws(() => run.delegate('developer', ' ', 'other'), /task/)
  assert.deepEqual(
    run.status().members.map((m) => m.id),
    ['main'],
  )
  const api = run.delegate('developer', 'first', 'api')
  const rejectExtra = () => {
    const before = run.status(),
      count = events.length
    assert.throws(
      () => run.delegate('developer', 'extra', 'ui'),
      /developer@ui.*maxMembers=1.*developer@api/,
    )
    assert.throws(
      () => run.delegate('reviewer', 'extra', 'api'),
      (error) =>
        error instanceof PlaybookError &&
        error.code === 'MEMBER_QUOTA_EXCEEDED' &&
        /reviewer@api.*Playbook maxMembers=1.*playbook_status/.test(error.message),
    )
    assert.deepEqual(run.status(), before)
    assert.equal(events.length, count)
  }
  rejectExtra()
  assert.equal(run.status().members[1].state, 'queued')
  assert.equal(run.status().members[1].name, 'api')
  assert.deepEqual(
    run.board.members('main').map((m) => m.id),
    ['main'],
  )
  assert.equal(run.delegate('developer', 'next', 'api'), api)
  await tick()
  assert.equal(run.status().members[1].state, 'idle')
  rejectExtra()
  run.bound(api, 'test', 'original')
  const question = run.ask(api, 'How?')
  run.fault(api, 'disconnected')
  rejectExtra()
  run.answer(question, 'like this')
  await tick()
  assert.equal(calls.length, 1)
  run.recover(api, run.status().members[1].fault.id)
  run.bound(api, 'test', 'replacement')
  await tick()
  assert.match(calls[1].input, /like this/)
  assert.deepEqual(
    calls.map((c) => c.id),
    [api, api],
  )
  assert.equal(events.filter((e) => e.type === 'member.created').length, 1)
  const roster = run.board.members('main')
  assert.deepEqual(summarize(events)[0].roster, roster)
  rejectExtra()
  const { run: other } = await setup(t, undefined, playbook)
  assert.equal(other.delegate('developer', 'independent', 'ui'), 'developer@ui')
})

test('the first named member owns subscriptions with and without a cap', async (t) => {
  for (const limit of [2, undefined]) {
    const playbook = await loadPlaybook(example)
    if (limit) playbook.roles.get('reviewer').config.maxMembers = limit
    const { run, calls, events } = await setup(t, undefined, playbook)
    const first = run.delegate('reviewer', 'API', 'api')
    const second = run.delegate('reviewer', 'UI', 'ui')
    if (limit) assert.throws(() => run.delegate('reviewer', 'third', 'reviewer'), /maxMembers=2/)
    else assert.equal(run.delegate('reviewer', 'third', 'reviewer'), 'reviewer')
    const author = run.delegate('developer', 'write', 'api')
    assert.deepEqual(run.board.list(first).subscriptions, ['changes.ready'])
    assert.deepEqual(run.board.list(second).subscriptions, [])
    assert.match(guidance({ run, id: first }, ''), /Board wakeups: changes.ready/)
    assert.doesNotMatch(guidance({ run, id: second }, ''), /Board wakeups/)
    const post = run.board.publish(author, 'submit-change', { text: 'patch' })
    await tick()
    assert.deepEqual(
      calls.filter((c) => c.input.includes(post.id)).map((c) => c.id),
      [first],
    )
    assert.deepEqual(events.find((e) => e.type === 'board.published').subscribers, [first])
    const [replay] = summarize(events)
    assert.deepEqual(
      replay.roles.filter((r) => r.subscribe.includes('changes.ready')).map((r) => r.id),
      [first],
    )
    assert.deepEqual(
      replay.roles.map((r) => r.id),
      run.status().members.map((m) => m.id),
    )
    assert.equal(replay.roles.find((r) => r.id === first).maxMembers, limit)
  }
})

test('a post reaches existing subscribers and leaves scarce slots for the Leader to allocate', async (t) => {
  const playbook = await loadPlaybook(example)
  const reviewer = playbook.roles.get('reviewer')
  for (const id of ['verifier', 'existing'])
    playbook.roles.set(id, { ...reviewer, id, writers: new Map() })
  playbook.leader.subscribe.push('changes.ready')
  playbook.config.maxMembers = 3
  const { run, calls, notices, events, assign } = await setup(t, undefined, playbook)
  await assign('developer', 'existing')
  const post = run.board.publish('developer', 'submit-change', { text: 'patch' })
  await tick()
  assert.equal(run.status().members.length, 3)
  assert.deepEqual(
    calls.map((call) => call.id),
    ['existing'],
  )
  assert.equal(run.board.read('main', post.id).input.text, 'patch')
  const matching = notices.filter((notice) => notice.includes(post.id))
  assert.equal(matching.length, 1)
  assert.match(matching[0], /Matching roles: leader, reviewer, verifier/)
  assert.equal(run.status().covering, undefined)
  assert.match(matching[0], /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=3, 2 used/)
  run.delegate('verifier', 'verify', 'api')
  assert.throws(() => run.delegate('reviewer', 'no room', 'api'), /Playbook maxMembers=3/)

  const full = await setup(t, undefined, { ...playbook, config: { maxMembers: 4 } })
  await full.assign('developer', 'existing')
  for (const text of ['initial', 'follow-up']) {
    const post = full.run.board.publish('developer', 'submit-change', { text })
    await tick()
    assert.equal(full.run.status().members.length, 5)
    assert.deepEqual(
      full.calls.filter((c) => c.input.includes(post.id)).map((c) => c.id),
      ['existing', 'reviewer', 'verifier'],
    )
    assert.ok(full.notices.some((notice) => notice.includes(post.id)))
  }
  assert.throws(
    () => full.run.delegate('reviewer', 'extra', 'second'),
    /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=4.*Reuse reviewer.*playbook_cover/,
  )
  assert.equal(full.run.delegate('reviewer', 'continue', 'reviewer'), 'reviewer')
})

test('zero Playbook capacity routes each matching role to one Leader notice without dispatch', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.config.maxMembers = 0
  const developer = playbook.roles.get('developer')
  const reviewer = playbook.roles.get('reviewer')
  assert.equal(delegationDisabled(playbook, playbook.leader), false)
  assert.equal(delegationDisabled(playbook, developer), true)
  playbook.leader.subscribe.push('changes.ready')
  developer.subscribe.push('changes.ready')
  const approve = reviewer.writers.get('approve')
  playbook.leader.writers.set('announce', { ...approve, topic: 'work.started' })
  developer.subscribe.push('work.started')
  const { run, calls, notices, events } = await setup(t, undefined, playbook)
  assert.equal(run.status().covering, undefined)
  assert.throws(() => run.delegate('developer', 'write', 'api'), /maxMembers=0.*playbook_cover/)
  assert.throws(() => run.board.publish('main', 'submit-change', { text: 'patch' }), /cannot write/)
  const start = run.board.publish('main', 'announce', { text: 'start' })
  assert.equal(start.role, 'leader')
  await tick()
  assert.match(notices.shift(), /Matching roles: developer/)
  assert.equal(run.status().covering, undefined)
  for (const reason of [undefined, '  ', 123]) {
    assert.throws(() => run.cover('developer', reason), /reason/)
    assert.equal(run.status().covering, undefined)
  }
  assert.ok(!events.some((e) => e.type === 'main.cover'))
  assert.equal(run.cover('developer', '  maxMembers=0  '), developer)
  assert.equal(events.at(-1).reason, 'maxMembers=0')
  const reference = /Role reference for temporary coverage/
  assert.match(guidance({ run, id: 'main' }, ''), reference)

  assert.throws(() => run.delegate('developer', 'write', 'api'), /maxMembers=0.*playbook_cover/)
  assert.throws(() => run.board.publish('main', 'announce', { text: 'start' }), /cannot write/)
  assert.throws(() => run.board.publish('main', 'approve', { text: 'ok' }), /cannot write/)
  const post = run.board.publish('main', 'submit-change', { text: 'patch' })
  await tick()
  assert.equal(post.sender, 'main')
  assert.equal(post.role, 'developer')
  assert.equal(run.board.read('main', post.id).role, 'developer')
  assert.equal(run.status().covering, 'developer')
  assert.equal(notices.length, 1)
  assert.match(
    notices[0],
    /Matching roles: leader, reviewer\. .*MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=0/,
  )
  const recorded = events.find((event) => event.postId === post.id)
  assert.equal(recorded.role, 'main')
  assert.equal(recorded.asRole, 'developer')
  assert.deepEqual(recorded.subscribers, ['main'])
  assert.throws(() => run.cover('reviewer', ' '), /reason/)
  assert.equal(run.role('main'), developer)
  assert.equal(run.cover('leader'), playbook.leader)
  assert.equal(events.at(-1).reason, undefined)
  assert.doesNotMatch(guidance({ run, id: 'main' }, ''), reference)
  assert.throws(() => run.board.publish('main', 'submit-change', { text: 'patch' }), /cannot write/)
  assert.deepEqual(
    run.status().members.map((m) => m.id),
    ['main'],
  )
  assert.deepEqual(calls, [])
})

test('temporary coverage ends on return and never steals an assigned subscription', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.config.maxMembers = 2
  const { run, calls, notices, assign } = await setup(t, undefined, playbook)
  await assign('developer')
  assert.throws(() => run.cover('missing'), { code: 'UNKNOWN_ROLE' })
  run.cover('reviewer', 'Reviewer unavailable')
  assert.deepEqual(run.board.list('main').subscriptions, ['changes.ready'])
  const publish = () => run.board.publish('developer', 'submit-change', { text: 'patch' })
  publish()
  await tick()
  assert.match(notices.shift(), /Matching roles: reviewer/)
  assert.deepEqual(calls, [])
  run.cover('leader')
  assert.deepEqual(run.board.list('main').subscriptions, [])
  const post = publish()
  await tick()
  assert.equal(calls[0].id, 'reviewer')
  assert.ok(calls[0].input.includes(post.id))
  run.cover('reviewer', 'Reviewer unavailable')
  publish()
  await tick()
  assert.equal(calls[1].id, 'reviewer')
  assert.deepEqual(run.board.list('main').subscriptions, [])
  run.close()
  assert.throws(() => run.cover('leader'), /abort/i)
})

test('a zero role limit requires coverage even with free Playbook slots', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.roles.get('reviewer').config.maxMembers = 0
  const { run, notices, calls, assign } = await setup(t, undefined, playbook)
  await assign('developer')
  assert.equal(run.status().covering, undefined)
  run.board.publish('developer', 'submit-change', { text: 'patch' })
  await tick()
  assert.match(notices[0], /Matching roles: reviewer/)
  assert.deepEqual(calls, [])
  run.cover('reviewer', 'Reviewer unavailable')
  run.cover('leader')
  assert.throws(() => run.delegate('reviewer', 'review', 'api'), /maxMembers=0.*playbook_cover/)
  assert.equal(run.status().covering, undefined)
})

test('a subscription can reserve the first slot and its role name remains reusable', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.roles.get('reviewer').config.maxMembers = 1
  const { run, calls } = await setup(t, undefined, playbook)
  const author = run.delegate('developer', 'write', 'api')
  assert.throws(() => run.board.publish(author, 'submit-change', {}))
  assert.equal(run.status().members.length, 2)
  const post = run.board.publish(author, 'submit-change', { text: 'patch' })
  assert.throws(() => run.delegate('reviewer', 'another', 'api'), /maxMembers=1/)
  assert.equal(run.delegate('reviewer', 'continue', 'reviewer'), 'reviewer')
  assert.equal(run.status().members[2].name, 'reviewer')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    [author, 'reviewer'],
  )
  assert.ok(calls[1].input.includes(post.id))
  assert.match(calls[1].input, /continue/)
})

test('only the Playbook location and entry file participate in discovery', async (t) => {
  const root = await folder(t)
  const legacy = join(root, '.agents/teams/demo')
  const current = join(root, '.agents/playbooks/demo')
  await mkdir(legacy, { recursive: true })
  await mkdir(current, { recursive: true })
  const manifest = '---\nname: demo\ndescription: Test\n---\nInstructions'
  await writeFile(join(legacy, 'TEAM.md'), manifest)
  await writeFile(join(current, 'TEAM.md'), manifest)
  const catalog = await discover(root, join(root, 'home'))
  assert.deepEqual(catalog.entries, [])
  assert.equal(catalog.errors.length, 1)
  assert.match(catalog.errors[0], /PLAYBOOK\.md/)
  await writeFile(join(current, 'PLAYBOOK.md'), manifest)
  const { entries, errors } = await discover(root, join(root, 'home'))
  assert.deepEqual(errors, [])
  assert.deepEqual(
    entries.map((e) => e.name),
    ['demo'],
  )
})

test('catalog deduplicates symlinked roots and validates roles only on activation', async (t) => {
  const base = await folder(t)
  const home = join(base, 'home')
  for (const root of [base, home]) {
    const path = join(root, '.agents/playbooks')
    await mkdir(path, { recursive: true })
    await symlink(example.directory, join(path, example.name))
  }
  const bad = join(base, '.agents/playbooks/bad')
  await mkdir(join(bad, 'roles/x'), { recursive: true })
  await writeFile(
    join(bad, 'PLAYBOOK.md'),
    '---\nname: bad\ndescription: demo\nroles: [x]\n---\nInstructions',
  )
  await symlink(join(example.directory, 'PLAYBOOK.md'), join(bad, 'roles/x/ROLE.md'))
  const catalog = await discover(base, home)
  assert.deepEqual(catalog.errors, [])
  assert.deepEqual(
    catalog.entries.filter((e) => e.name === example.name).map((e) => e.source),
    ['project'],
  )
  assert.deepEqual(
    catalog.entries.find((e) => e.name === example.name).layers.map((layer) => layer.source),
    ['project'],
  )
  assert.doesNotMatch(JSON.stringify(catalog), /Own the edits/)
  await assert.rejects(
    loadPlaybook(catalog.entries.find((e) => e.name === 'bad')),
    /roles.*x.*ROLE.md.*escapes/,
  )
})

test('plain 0.3 roles, warnings, malformed Playbooks and invalid subscriptions', async (t) => {
  const directory = await folder(t)
  const load = () => loadPlaybook({ ...example, directory })
  const define = (head, body = 'Instructions') =>
    writeFile(
      join(directory, 'PLAYBOOK.md'),
      '---\nname: patch-review\ndescription: demo\n' + head + '\n---\n' + body,
    )
  const valid = 'roles: [writer]'
  for (const head of [
    'roles: []',
    'roles: [leader]',
    'roles: [main]',
    'roles: [x,x]',
    valid + '\nspec: "2"',
    valid + '\nname: other',
    valid + '\nskills: [false]',
    valid + '\nboard: {}',
    valid + '\nsubscribe: [changes.ready, changes.ready]',
    valid + '\nsubscribe: [changes.ready.now]',
    valid + '\nspec: "0.1"',
    valid + '\nspec: "0.2"',
    valid + '\nspec: 0.3',
    valid + '\nmembers: [writer]',
    'members: [writer]',
  ]) {
    await define(head)
    await assert.rejects(load(), /PLAYBOOK.md/)
  }
  await define(valid, '   ')
  await assert.rejects(load(), /body/)
  await define(valid + '\nfuture: true')
  await mkdir(join(directory, 'members/writer'), { recursive: true })
  await writeFile(
    join(directory, 'members/writer/MEMBER.md'),
    '---\ndescription: Write\n---\nWrite a brief',
  )
  await assert.rejects(load(), /roles.*writer.*ROLE.md/)
  await mkdir(join(directory, 'roles/writer'), { recursive: true })
  await writeFile(
    join(directory, 'roles/writer/ROLE.md'),
    '---\ndescription: Write\nskills: [edit]\n---\nWrite a brief',
  )
  const playbook = await load()
  assert.match(playbook.warnings[0], /future/)
  assert.deepEqual(playbook.roles.get('writer').skills, ['edit'])
  assert.deepEqual(playbook.leader.skills, [])
  for (const role of [playbook.leader, playbook.roles.get('writer')]) {
    assert.equal(role.writers.size, 0)
    assert.deepEqual(role.subscribe, [])
    assert.deepEqual(role.config, {})
  }
  const { run } = await setup(t, undefined, playbook)
  run.delegate('writer', 'task', 'writer')
  run.bound('writer', 'test')
  assert.equal(run.board.goals('writer')[0].text, run.goal)
  assert.equal(run.board.members('writer')[1].id, 'writer')
  await define(valid + '\nsubscribe: [notes.created]')
  await assert.rejects(load(), /no writer for notes.created/)
})

test('validate local definitions, one writer per topic, authority and role configuration', async (t) => {
  const directory = await folder(t)
  await cp(example.directory, directory, { recursive: true })
  const load = () => loadPlaybook({ ...example, directory })
  const role = join(directory, 'roles/developer')
  await mkdir(join(directory, 'authority'))
  await writeFile(join(directory, 'authority/consult.md'), 'Ask before publishing')
  await writeFile(join(role, 'config.json'), '{"harness":"fast","model":"small","maxMembers":1}')
  const playbook = await load()
  assert.deepEqual(playbook.roles.get('developer').config, {
    harness: 'fast',
    model: 'small',
    maxMembers: 1,
  })
  const { run } = await setup(t, undefined, playbook)
  run.delegate('developer', 'test', 'developer')
  run.delegate('reviewer', 'test', 'reviewer')
  for (const id of ['main', 'reviewer', 'developer'])
    assert.match(guidance({ run, id }, ''), /Ask before publishing/)
  await writeFile(join(role, 'config.json'), '{"command":"untrusted"}')
  await assert.rejects(load(), /config.json.*command/)
  await writeFile(join(role, 'config.json'), '{"maxMembers":-1}')
  await assert.rejects(load(), /config.json.*maxMembers/)
  await writeFile(join(role, 'config.json'), '{}')
  const path = join(role, 'tools/another.md')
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

test('equal goal text within a clock tick still identifies one entry after completion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const { run } = await setup(t)
  const { board } = run
  const first = board.addGoal('main', 'check')
  const last = board.addGoal('main', 'check')
  assert.notEqual(first.createdAt, last.createdAt)
  board.completeGoal('main', last)
  const next = board.addGoal('main', 'check')
  assert.throws(() => board.completeGoal('main', last), { code: 'UNKNOWN_GOAL' })
  assert.deepEqual(board.goals('main').slice(1), [first, next])
})

test('goals are private to one activation and only the Leader can add or complete them', async (t) => {
  const { run, calls, notices, assign } = await setup(t)
  await assign('developer', 'reviewer')
  const { board } = run
  const other = await setup(t)
  const [initial] = board.goals('reviewer')
  assert.equal(initial.text, run.goal)
  assert.equal(new Date(initial.createdAt).toISOString(), initial.createdAt)
  assert.deepEqual(Object.keys(initial).sort(), ['createdAt', 'text'])
  assert.throws(() => board.members('unknown'), /Unknown/)
  assert.throws(() => board.goals('unknown'), /Unknown/)
  assert.throws(() => board.addGoal('developer', 'edit'), /Leader/)
  assert.throws(() => board.completeGoal('developer', initial), /Leader/)
  for (const invalid of ['', null, [], '  '])
    assert.throws(() => board.addGoal('main', invalid), /Expected/)
  const more = ['verify', 'report', 'check CI', 'review'].map((text) => board.addGoal('main', text))
  board.goals('developer')[0].text = 'mutated'
  assert.throws(() => board.addGoal('main', 'extra'), { code: 'GOAL_QUOTA_EXCEEDED' })
  assert.deepEqual(board.goals('reviewer'), [initial, ...more])
  assert.deepEqual(board.completeGoal('main', more[1]), more[1])
  assert.throws(() => board.completeGoal('main', more[1]), { code: 'UNKNOWN_GOAL' })
  const extra = board.addGoal('main', 'extra')
  assert.deepEqual(board.goals('reviewer'), [initial, more[0], more[2], more[3], extra])
  assert.deepEqual(
    other.run.board.goals('main').map((g) => g.text),
    ['Goal'],
  )
  assert.deepEqual(board.list('main').messages, [])
  assert.match(guidance({ run, id: 'main' }, ''), /board_add_goal/)
  const instructions = guidance({ run, id: 'developer' }, '')
  assert.match(instructions, /board_members.*board_goals/)
  assert.doesNotMatch(instructions, /board_add_goal/)
  await tick()
  assert.deepEqual(calls, [])
  assert.deepEqual(notices, [])
  run.close()
  assert.throws(() => board.addGoal('main', 'late'), /abort/i)
  assert.throws(() => board.goals('main'), /abort/i)
  assert.throws(() => board.members('main'), /abort/i)
})

test('read history without grants or side effects, reject unauthorized and invalid writes', async (t) => {
  const { run, calls, assign } = await setup(t)
  await assign('developer', 'reviewer')
  const b = run.board
  assert.throws(() => b.publish('main', 'approve', { text: 'forged' }), /cannot write/)
  for (const input of [{}, { text: '' }, { text: 'ok', topic: 'other' }])
    assert.throws(() => b.publish('developer', 'submit-change', input))
  assert.deepEqual(b.list('main').messages, [])
  const post = b.publish('reviewer', 'approve', { text: 'Original wording' })
  post.input.text = 'changed'
  const result = b.list('main', { query: 'original' })
  assert.equal(result.messages[0].preview, 'Original wording')
  assert.equal(b.read('developer', post.id).input.text, 'Original wording')
  assert.equal('input' in result.messages[0], false)
  for (let i = 0; i < 30; i++) b.publish('reviewer', 'approve', { text: 'item ' + i })
  const first = b.list('main')
  assert.equal(first.messages.length, 20)
  assert.equal(b.list('developer', { before: first.before }).messages.length, 11)
  await tick()
  assert.deepEqual(calls, [])
  const other = await setup(t)
  assert.throws(() => other.run.board.read('main', post.id), /Unknown/)
  assert.throws(() => other.run.board.list('main', { after: first.before }), /cursor/)
})

test('only exact subscribers wake and busy members keep every message reference', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, assign } = await setup(t, (role) =>
    role.id === 'reviewer' ? gate.promise : 'done',
  )
  await assign('developer')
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

test('one serial inbox per member, parallel roles and a single idle notice', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, notices } = await setup(t, () => gate.promise)
  run.delegate('developer', 'first', 'developer')
  await tick()
  run.delegate('developer', 'second', 'developer')
  run.delegate('developer', 'third', 'developer')
  run.delegate('reviewer', 'independent', 'reviewer')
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
test('busy members claim only their current answers once, without dispatching queued work', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, events } = await setup(t, () => gate.promise)
  const api = run.delegate('developer', 'first', 'api')
  const ui = run.delegate('developer', 'other', 'ui')
  await tick()
  const batch = run.status().members.find((m) => m.id === api).batchId
  run.received(ui)
  run.delegate('developer', 'later', 'api')
  const question = run.ask(api, 'Scope?')
  run.answer(question, 'CSV only')
  assert.equal(run.takeUpdates(ui), undefined)
  assert.equal(run.takeUpdates(api), undefined)
  run.received(api)
  assert.deepEqual(run.takeUpdates(api), { batch, messages: ['Leader answer to "Scope?": CSV only'] })
  assert.equal(run.takeUpdates(api), undefined)
  assert.throws(() => run.answer(question, 'again'), /already answered/)
  const [view] = summarize(events)
  assert.equal(view.dispatches, 2)
  assert.equal(view.queued, 1)
  const active = view.batches.find((b) => b.batchId === batch)
  assert.equal(active.source, 'assignment')
  assert.equal(active.triggers[1].questionId, question)
  assert.equal(active.triggers[1].steeredAt, events.find((e) => e.type === 'member.steered').time)
  gate.resolve('ok')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.input),
    ['Leader assignment: first', 'Leader assignment: other', 'Leader assignment: later'],
  )
  assert.equal(summarize(events)[0].queued, 0)
})

test('missed updates and answers to earlier questions follow up instead of steering a later batch', async (t) => {
  const turns = []
  const { run, calls, events } = await setup(t, () => {
    const turn = Promise.withResolvers()
    turns.push(turn)
    return turn.promise
  })
  const id = run.delegate('developer', 'start', 'api')
  await tick()
  run.received(id)
  const first = run.ask(id, 'first?')
  const late = run.ask(id, 'late?')
  run.answer(first, 'unread')
  turns[0].resolve('yield')
  await tick()
  assert.match(calls[1].input, /unread/)
  run.received(id)
  run.answer(late, 'earlier work')
  assert.equal(run.takeUpdates(id), undefined)
  turns[1].resolve('end')
  await tick()
  assert.match(calls[2].input, /earlier work/)
  turns[2].resolve('done')
  await tick()
  assert.deepEqual(summarize(events)[0].bySource, { assignment: 1, answer: 2 })
})

async function taskExample(t) {
  const directory = await folder(t)
  await cp(example.directory, directory, { recursive: true })
  for (const path of ['developer/tools/submit-change.md', 'reviewer/tools/request-changes.md']) {
    const file = join(directory, 'roles', path)
    await writeFile(
      file,
      (await readFile(file, 'utf8')).replace(
        '  properties:',
        '  properties:\n    task: {type: string}\n    revision: {type: string}',
      ),
    )
  }
  return loadPlaybook({ ...example, directory })
}

test('a new revision remains queued while the previous batch reads updates and reports', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, events } = await setup(
    t,
    (role) => (role.id === 'reviewer' ? gate.promise : 'ready'),
    await taskExample(t),
  )
  const author = run.delegate('developer', 'write', 'api')
  const submit = (revision) =>
    run.board.publish(author, 'submit-change', { text: 'patch', task: 'export', revision })
  const first = submit('v1')
  await tick()
  run.received('reviewer')
  const second = submit('v2')
  const id = run.ask('reviewer', 'Which format?')
  run.answer(id, 'CSV')
  assert.deepEqual(run.takeUpdates('reviewer').messages, ['Leader answer to "Which format?": CSV'])
  assert.equal(run.takeUpdates('reviewer'), undefined)
  gate.resolve('v1 rejected')
  await tick()
  const turns = calls.filter((c) => c.id === 'reviewer')
  assert.equal(turns.length, 2)
  assert.ok(turns[0].input.includes(first.id))
  assert.ok(!turns[0].input.includes(second.id))
  assert.ok(turns[1].input.includes(second.id))
  assert.equal(events.filter((e) => e.type === 'member.steered').length, 1)
})

test('a reply finds the matching publisher after reentry without replaying work', async (t) => {
  const home = process.env.HOME
  let run
  t.after(() => {
    process.env.HOME = home
    run?.close()
  })
  process.env.HOME = await folder(t)
  const playbook = await taskExample(t)
  const scope = { harness: 'codex', session: 'routing' }
  const calls = []
  const host = {
    log() {},
    notify() {},
    async run(_role, input, _signal, _batch, id) {
      run.received(id)
      calls.push({ id, input })
      return 'done'
    },
  }
  run = new PlaybookRun(playbook, 'Goal', host, scope)
  const api = run.delegate('developer', 'API', 'api')
  const ui = run.delegate('developer', 'UI', 'ui')
  await tick()
  const submit = (member, task, revision) =>
    run.board.publish(member, 'submit-change', { text: 'patch', task, revision })
  submit(ui, 'export', 'v1')
  submit(api, 'export', 'v2')
  submit(ui, 'import', 'v1')
  await tick()
  run.close()
  calls.length = 0
  run = new PlaybookRun(playbook, 'Goal', host, scope)
  await tick()
  assert.deepEqual(calls, [])
  const reply = async (ref, target) => {
    const post = run.board.publish('reviewer', 'request-changes', { text: 'fix', ...ref })
    await tick()
    assert.deepEqual(
      calls.filter((c) => c.input.includes(post.id)).map((c) => c.id),
      [target],
    )
  }
  await reply({ task: 'export', revision: 'v1' }, ui)
  await reply({ task: 'export', revision: 'v2' }, api)
  await reply({ task: 'import' }, ui)
  await reply({ task: 'export' }, api)
  await reply({ task: 'unknown' }, api)
  run.fault(ui, 'disconnected')
  const failure = run.board.publish('reviewer', 'request-changes', {
    text: 'late finding',
    task: 'import',
    revision: 'v1',
  })
  await tick()
  const blocked = run.status().members.find((m) => m.id === ui)
  assert.equal(blocked.queued, 1)
  assert.ok(!calls.some((c) => c.input.includes(failure.id)))
  run.recover(ui, blocked.fault.id)
  await tick()
  assert.equal(calls.at(-1).id, ui)
  assert.ok(calls.at(-1).input.includes(failure.id))
})

test('a matching subscription steers by Board reference, independent and unkeyed posts follow up', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, events } = await setup(
    t,
    (role) => (role.id === 'reviewer' ? gate.promise : 'ready'),
    await taskExample(t),
  )
  run.delegate('developer', 'write', 'developer')
  await tick()
  const post = (input) => run.board.publish('developer', 'submit-change', { text: 'change', ...input })
  post({ task: 'export' })
  await tick()
  run.received('reviewer')
  const other = post({ task: 'import' })
  const a = post({ task: 'export' })
  const unkeyed = post({})
  const b = post({ task: 'export' })
  const updates = run.takeUpdates('reviewer')
  assert.equal(updates.messages.length, 2)
  assert.ok(updates.messages[0].includes(a.id))
  assert.ok(updates.messages[1].includes(b.id))
  assert.equal(run.takeUpdates('reviewer'), undefined)
  assert.equal(summarize(events)[0].queued, 2)
  gate.resolve('ok')
  await tick()
  assert.equal(calls.length, 3)
  assert.ok(calls[2].input.includes(other.id))
  assert.ok(calls[2].input.includes(unkeyed.id))
  assert.ok(!calls[2].input.includes(a.id))
  const [stats] = summarize(events)
  assert.equal(stats.queued, 0)
  assert.equal(stats.batches[1].triggers.length, 3)
  assert.equal(stats.batches[2].triggers.length, 2)
})

test('in-flight handoffs keep their automatic ancestry and still trip loop protection', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls } = await setup(t, () => gate.promise, await taskExample(t))
  run.delegate('developer', 'start', 'developer')
  await tick()
  run.received('developer')
  const submit = () => run.board.publish('developer', 'submit-change', { task: 'api', text: 'ready' })
  submit()
  await tick()
  run.received('reviewer')
  for (let i = 1; i <= 4; i++) {
    run.board.publish('reviewer', 'request-changes', { task: 'api', text: 'revise' })
    assert.ok(run.takeUpdates('developer'))
    submit()
    assert.equal(!!run.takeUpdates('reviewer'), i < 4)
  }
  assert.equal(run.status().loops[0].repetitions, 5)
  assert.equal(calls.length, 2)
  gate.resolve('ok')
  await tick()
})

test('a question is scoped to one run, delivered once and answered once', async (t) => {
  const { run, calls, notices, assign } = await setup(t)
  await assign('reviewer')
  const other = await setup(t)
  const key = run.ask('reviewer', 'Which account?')
  await tick()
  assert.equal(notices.length, 1)
  assert.throws(() => other.run.answer(key, 'wrong playbook'), /Unknown/)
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
  run.delegate('developer', 'edit', 'developer')
  await tick()
  run.close()
  assert.equal(calls[0].signal.aborted, true)
  gate.resolve('late result')
  await tick()
  assert.deepEqual(notices, [])
  assert.throws(() => run.board.publish('developer', 'submit-change', { text: 'late' }), /abort/i)
})
test('replacement sessions get only the latest Board references for their own member', async (t) => {
  const { run, events } = await setup(t)
  const api = run.delegate('developer', 'private task', 'api')
  const ui = run.delegate('developer', 'separate work', 'ui')
  assert.equal(run.newSessionPrompt(api, 'first'), 'first')
  // Simulate pickup before a rebind. Board references are independent of turn completion.
  await Promise.resolve()
  run.received(api)
  const older = run.board.report(api, 'old report')
  const change = run.board.publish(api, 'submit-change', { text: 'patch body' })
  const report = run.board.report(api, 'new report')
  const other = run.board.report(ui, 'other report')
  const count = events.length
  const prompt = run.newSessionPrompt(api, 'continue')
  assert.equal(events.length, count)
  assert.ok(prompt.includes(report.id) && prompt.includes(change.id))
  assert.ok(!prompt.includes(older.id) && !prompt.includes(other.id))
  assert.doesNotMatch(prompt, /private task|patch body|report/)
  assert.match(prompt, /board_goals.*\n.*board_read.*\n.*board_read.*\ncontinue$/)
  assert.equal(run.newSessionPrompt(ui, 'first'), 'first')
  await tick()
})

test('a failure and many independent turns leave dispatch available', async (t) => {
  const { run, notices, calls } = await setup(t, async () => {
    if (calls.length === 1) throw new Error('lost session')
    return 'done'
  })
  for (let i = 0; i < 40; i++) {
    run.delegate('developer', 'independent task ' + i, 'developer')
    await tick()
  }
  assert.match(notices[0], /lost session/)
  assert.equal(calls.length, 40)
  assert.deepEqual(run.status().loops, [])
})

test('a self-subscribed role excludes only the author and reads never wake members', async (t) => {
  const playbook = await loadPlaybook(example)
  const reviewer = playbook.roles.get('reviewer')
  reviewer.subscribe.push('reviews.approved')
  reviewer.config.maxMembers = 2
  const { run, calls, events } = await setup(t, undefined, playbook)
  const first = run.delegate('reviewer', 'check API', 'api')
  const second = run.delegate('reviewer', 'check UI', 'ui')
  await tick()
  const states = () => run.status().members.map(({ id, state }) => [id, state])
  const idle = states()
  const own = run.board.publish(first, 'approve', { text: 'first' })
  run.board.read('main', own.id)
  assert.deepEqual(run.board.list(first).subscriptions, reviewer.subscribe)
  assert.deepEqual(run.board.list(second).subscriptions, [])
  assert.deepEqual(run.board.list('main').subscriptions, [])
  assert.throws(() => run.board.list('reviewer'), { code: 'UNKNOWN_MEMBER' })
  await tick()
  assert.deepEqual(states(), idle)
  assert.equal(calls.length, 2)
  const peer = run.board.publish(second, 'approve', { text: 'second' })
  await tick()
  assert.deepEqual(
    calls.filter((c) => c.input.includes(peer.id)).map((c) => c.id),
    [first],
  )
  assert.deepEqual(
    events.filter((e) => e.type === 'board.published').map((e) => e.subscribers),
    [[], [first]],
  )
})

test('open goals alone leave main quiet, including during coverage', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const { run, notices, calls, events } = await setup(t)
  const [main] = run.board.members('main')
  assert.equal(main.role, 'leader')
  run.cover('developer', 'No developer slot')
  const [acting] = run.board.members('main')
  assert.equal(acting.id, 'main')
  assert.equal(acting.role, 'developer')
  assert.equal(acting.joinedAt, main.joinedAt)
  t.mock.timers.tick(9 * 60_000)
  run.userInput()
  const post = run.progress('main', undefined, 'Reading the diff')
  assert.equal(post.role, 'developer')
  assert.equal(post.sender, 'main')
  t.mock.timers.tick(60_000)
  assert.equal(notices.length, 0)
  assert.equal(run.board.hasGoals, true)
  assert.equal(run.mainReminderDue, false)
  assert.equal(run.status().covering, 'developer')
  run.cover('leader')
  const [goal] = run.board.goals('main')
  assert.equal(run.mainReminderDue, false)
  run.board.completeGoal('main', goal)
  t.mock.timers.tick(60 * 60_000)
  assert.equal(notices.length, 0)
  assert.equal(calls.length, 0)
  assert.equal(events.filter((e) => e.type === 'member.heartbeat').length, 0)
})

test('main reviews work and unanswered questions until coordination ends', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const work = Promise.withResolvers()
  const { run, notices } = await setup(t, () => work.promise)
  const id = run.delegate('developer', 'Check', 'api')
  await tick()
  t.mock.timers.tick(599_999)
  assert.deepEqual(notices, [])
  t.mock.timers.tick(1)
  assert.match(notices.shift(), /review open goals/)
  assert.equal(run.mainReminderDue, true)
  run.board.members('main')
  assert.equal(run.mainReminderDue, false)
  const key = run.ask(id, 'Publish?')
  work.resolve('blocked')
  await tick()
  assert.equal(run.busy, false)
  assert.match(notices.shift(), /Publish/)
  t.mock.timers.tick(600_000)
  assert.match(notices.shift(), /review open goals/)
  assert.equal(run.mainReminderDue, true)
  run.answer(key, 'No')
  await tick()
  assert.match(notices.shift(), /idle/)
  assert.equal(run.mainReminderDue, false)
  t.mock.timers.tick(60 * 60_000)
  assert.deepEqual(notices, [])
})

test('progress is shared without wakeups, liveness and Board reads never replace a report', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const work = Promise.withResolvers()
  const { run, events, calls } = await setup(t, () => work.promise)
  const id = run.delegate('developer', 'write', 'api')
  await tick()
  const batch = run.status().members[1].batchId
  assert.throws(() => run.progress(id, batch, 'before pickup'), /received/)
  run.received(id)
  t.mock.timers.tick(9 * 60_000)
  run.progress(id, batch)
  run.board.goals(id)
  run.board.members('main')
  t.mock.timers.tick(60_000)
  assert.equal(run.mainReminderDue, false)
  t.mock.timers.tick(10 * 60_000)
  const beats = () => events.filter((e) => e.role === id && e.type === 'member.heartbeat')
  assert.equal(beats().length, 1)
  assert.match(run.takeReminder(id), /playbook_progress/)
  assert.equal(run.takeReminder(id), undefined)
  t.mock.timers.tick(60_000)
  assert.throws(() => run.progress(id, 'stale', 'not shared'), /received/)
  const post = run.progress(id, batch, 'Checking tests')
  assert.equal(post.kind, 'progress')
  assert.equal(post.createdAt, run.board.members('main')[1].lastProgressAt)
  assert.equal(post.input.text, 'Checking tests')
  run.progress('main', undefined, 'Reviewing tests')
  assert.deepEqual(
    run.board.list('main', { query: 'tests', kind: 'progress', sender: id }).messages.map((m) => m.id),
    [post.id],
  )
  assert.deepEqual(run.board.list(id, { kind: 'collaboration' }).messages, [])
  assert.ok(events.filter((e) => e.type === 'board.published').every((e) => e.subscribers.length === 0))
  t.mock.timers.tick(9 * 60_000)
  assert.equal(beats().length, 1)
  t.mock.timers.tick(60_000)
  assert.equal(beats().length, 2)
  run.progress(id, batch, 'Tests passed')
  assert.equal(run.takeReminder(id), undefined)
  run.ask(id, 'Publish?')
  t.mock.timers.tick(20 * 60_000)
  assert.equal(beats().length, 2)
  work.resolve('ready')
  await tick()
  assert.equal(calls.length, 1)
  assert.throws(() => run.progress(id, batch, 'late'), /received/)
})

test('a held notification preserves evidence and isolates other tasks, resume and stop are explicit', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  let relay = true
  const { run, notices, events, calls } = await setup(t, (role) => {
    if (relay)
      run.board.publish(role.id, role.id === 'developer' ? 'submit-change' : 'request-changes', {
        text: 'check',
      })
    return 'done'
  })
  run.delegate('developer', 'begin', 'developer')
  await tick()
  assert.equal(calls.length, 9)
  assert.equal(events.filter((e) => e.type === 'loop.warning').length, 2)
  assert.ok(notices.some((n) => n.includes('SUSPECTED_LOOP')))
  const [held] = run.status().loops
  assert.equal(held.repetitions, 5)
  assert.equal(held.to, 'reviewer')
  assert.equal(run.board.read('main', held.postId).kind, 'collaboration')
  assert.equal(run.busy, false)
  t.mock.timers.tick(600_000)
  assert.equal(run.mainReminderDue, true)
  relay = false
  run.delegate('reviewer', 'another task', 'reviewer')
  await tick()
  assert.equal(calls.at(-1).input, 'Leader assignment: another task')
  run.resolveLoop(held.id, 'resume')
  await tick()
  assert.ok(calls.at(-1).input.includes(held.postId))
  assert.throws(() => run.resolveLoop(held.id, 'resume'), { code: 'UNKNOWN_LOOP' })
  relay = true
  run.delegate('developer', 'new task', 'developer')
  await tick()
  const [again] = run.status().loops
  assert.notEqual(held.id, again.id)
  const count = calls.length
  run.resolveLoop(again.id, 'stop')
  await tick()
  assert.equal(calls.length, count)
  assert.deepEqual(run.status().loops, [])
  assert.ok(run.board.read('main', again.postId))
})

test('fan-in never sums sibling edges, and a path of 20 distinct hops pauses', async (t) => {
  const { LoopGuard, ancestry } = await import('../dist/runtime/loop-guard.js')
  const events = []
  const guard = new LoopGuard((action, loop) => events.push({ action, ...loop }))
  let trace
  for (let i = 1; i <= 20; i++) {
    const next = () =>
      guard.follow(
        trace,
        'worker' + i,
        { kind: 'subscription', postId: 'p' + i, by: 'worker' + (i - 1), topic: 'next' },
        'notice',
      )
    const peers = Array.from({ length: 6 }, () => ({ trace: next() }))
    if (i === 20) break
    trace = ancestry(peers)
    assert.equal(trace.depth, i)
    assert.equal(Math.max(...trace.counts.values()), 1)
  }
  assert.ok(events.length > 0 && events.every((e) => e.action === 'paused' && e.depth === 20))
})
