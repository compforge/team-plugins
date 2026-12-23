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
  RunnerRegistry,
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
    runners: new RunnerRegistry(({ metadata: { id }, spec: { role } }) => ({
      run({ input, signal }) {
        calls.push({ id, input, signal })
        return execute(role, input, signal)
      },
    })),
    observe: (event) => events.push(event),
    notify: (text) => notices.push(text),
    log() {},
  })
  t.after(() => run.close())
  async function assign(...roles) {
    for (const role of roles)
      run.sendMessage('main', { content: 'Initial assignment', receivers: [role] })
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
    runners: new RunnerRegistry(({ metadata: { id }, spec: { role } }) => ({
      run({ input, batchId }) {
        const turn = Promise.withResolvers()
        calls.push({ id, role, input, batchId })
        turns.push(turn)
        return turn.promise
      },
    })),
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
    assert.throws(
      () => run.sendMessage('main', { content: 'test', receivers: ['developer' + '@' + label] }),
      /Unknown/,
    )
  assert.throws(() => run.sendMessage('main', { content: 'test', receivers: ['leader@api'] }), /Unknown/)
  assert.throws(() => run.board.list('developer@api'), /Unknown/)
  const api = run.sendMessage('main', { content: 'A', receivers: ['developer@api'] }).receivers[0]
  const ui = run.sendMessage('main', { content: 'B', receivers: ['developer@ui'] }).receivers[0]
  await tick()
  assert.equal(calls[0].role, playbook.roles.get('developer'))
  assert.deepEqual(
    calls.map((c) => c.id),
    [api, ui],
  )
  assert.deepEqual(run.subscriptions(ui), [])
  run.sendMessage('main', { content: 'C', receivers: ['developer@api'] })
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
  assert.ok(calls[2].input.includes(run.board.list('main', { query: 'C' }).messages.at(-1).id))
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
  assert.throws(
    () => run.sendMessage('main', { content: ' ', receivers: ['developer@other'] }),
    /content/,
  )
  assert.deepEqual(
    run.status().members.map((m) => m.id),
    ['main'],
  )
  const api = run.sendMessage('main', { content: 'first', receivers: ['developer@api'] }).receivers[0]
  const rejectExtra = () => {
    const before = run.status(),
      count = events.length
    assert.throws(
      () => run.sendMessage('main', { content: 'extra', receivers: ['developer@ui'] }),
      /developer@ui.*maxMembers=1.*developer@api/,
    )
    assert.throws(
      () => run.sendMessage('main', { content: 'extra', receivers: ['reviewer@api'] }),
      (error) =>
        error instanceof PlaybookError &&
        error.code === 'MEMBER_QUOTA_EXCEEDED' &&
        /reviewer@api.*Playbook maxMembers=1.*read_members/.test(error.message),
    )
    assert.deepEqual(run.status(), before)
    assert.equal(events.length, count)
  }
  rejectExtra()
  assert.equal(run.status().members[1].phase, 'queued')
  assert.equal(run.status().members[1].name, 'api')
  assert.deepEqual(
    run.board.members('main').map((m) => m.id),
    ['main', api],
  )
  assert.equal(
    run.sendMessage('main', { content: 'next', receivers: ['developer@api'] }).receivers[0],
    api,
  )
  await tick()
  assert.equal(run.status().members[1].phase, 'idle')
  rejectExtra()
  run.bound(api, 'test', 'original')
  const question = run.sendMessage(api, { receivers: ['main'], content: 'How?' })
  run.fault(api, 'disconnected')
  rejectExtra()
  const answer = run.sendMessage('main', { replyTo: question.id, content: 'like this' })
  await tick()
  assert.equal(calls.length, 1)
  run.recover(api, run.status().members[1].fault.id)
  run.bound(api, 'test', 'replacement')
  await tick()
  assert.ok(calls[1].input.includes(answer.id))
  assert.deepEqual(
    calls.map((c) => c.id),
    [api, api],
  )
  assert.equal(events.filter((e) => e.type === 'member.created').length, 1)
  const roster = run.board.members('main')
  assert.deepEqual(summarize(events)[0].roster, roster)
  rejectExtra()
  const { run: other } = await setup(t, undefined, playbook)
  assert.equal(
    other.sendMessage('main', { content: 'independent', receivers: ['developer@ui'] }).receivers[0],
    'developer@ui',
  )
})

test('the first named member owns subscriptions with and without a cap', async (t) => {
  for (const limit of [2, undefined]) {
    const playbook = await loadPlaybook(example)
    if (limit) playbook.roles.get('reviewer').config.maxMembers = limit
    const { run, calls, events } = await setup(t, undefined, playbook)
    const first = run.sendMessage('main', { content: 'API', receivers: ['reviewer@api'] }).receivers[0]
    const second = run.sendMessage('main', { content: 'UI', receivers: ['reviewer@ui'] }).receivers[0]
    if (limit)
      assert.throws(
        () => run.sendMessage('main', { content: 'third', receivers: ['reviewer'] }),
        /maxMembers=2/,
      )
    else
      assert.equal(
        run.sendMessage('main', { content: 'third', receivers: ['reviewer'] }).receivers[0],
        'reviewer',
      )
    const author = run.sendMessage('main', { content: 'write', receivers: ['developer@api'] })
      .receivers[0]
    assert.deepEqual(run.subscriptions(first), ['changes.ready'])
    assert.deepEqual(run.subscriptions(second), [])
    assert.match(guidance({ run, id: first }, ''), /Board wakeups: changes.ready/)
    assert.doesNotMatch(guidance({ run, id: second }, ''), /Board wakeups/)
    const post = run.sendMessage(author, { topic: 'changes.ready', content: 'patch' })
    await tick()
    assert.deepEqual(
      calls.filter((c) => c.input.includes(post.id)).map((c) => c.id),
      [first],
    )
    assert.deepEqual(events.find((e) => e.type === 'board.published').subscribers, [first])
    const [replay] = summarize(events)
    assert.deepEqual(
      replay.roles.filter((r) => r.watch.includes('changes.ready')).map((r) => r.id),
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
  for (const id of ['verifier', 'existing']) playbook.roles.set(id, { ...reviewer, id })
  playbook.leader.watch.push('changes.ready')
  playbook.config.maxMembers = 3
  const { run, calls, notices, events, assign } = await setup(t, undefined, playbook)
  await assign('developer', 'existing')
  const post = run.sendMessage('developer', { topic: 'changes.ready', content: 'patch' })
  await tick()
  assert.equal(run.status().members.length, 3)
  assert.deepEqual(
    calls.map((call) => call.id),
    ['existing'],
  )
  assert.equal(run.board.read('main', post.id).content, 'patch')
  const matching = notices.filter((notice) => notice.includes(post.id))
  assert.equal(matching.length, 1)
  assert.match(matching[0], /Matching roles: leader, reviewer, verifier/)
  assert.equal(run.status().covering, undefined)
  assert.match(matching[0], /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=3, 2 used/)
  run.sendMessage('main', { content: 'verify', receivers: ['verifier@api'] })
  assert.throws(
    () => run.sendMessage('main', { content: 'no room', receivers: ['reviewer@api'] }),
    /Playbook maxMembers=3/,
  )

  const full = await setup(t, undefined, { ...playbook, config: { maxMembers: 4 } })
  await full.assign('developer', 'existing')
  for (const text of ['initial', 'follow-up']) {
    const post = full.run.sendMessage('developer', { topic: 'changes.ready', content: text })
    await tick()
    assert.equal(full.run.status().members.length, 5)
    assert.deepEqual(
      full.calls
        .filter((c) => c.input.includes(post.id))
        .map((c) => c.id)
        .sort(),
      ['existing', 'reviewer', 'verifier'],
    )
    assert.ok(full.notices.some((notice) => notice.includes(post.id)))
  }
  assert.throws(
    () => full.run.sendMessage('main', { content: 'extra', receivers: ['reviewer@second'] }),
    /MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=4.*Reuse reviewer.*playbook_cover/,
  )
  assert.equal(
    full.run.sendMessage('main', { content: 'continue', receivers: ['reviewer'] }).receivers[0],
    'reviewer',
  )
})

test('zero Playbook capacity routes each matching role to one Leader notice without dispatch', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.config.maxMembers = 0
  const developer = playbook.roles.get('developer')
  const reviewer = playbook.roles.get('reviewer')
  assert.equal(delegationDisabled(playbook, playbook.leader), false)
  assert.equal(delegationDisabled(playbook, developer), true)
  playbook.leader.watch.push('changes.ready')
  developer.watch.push('changes.ready')

  developer.watch.push('work.started')
  const { run, calls, notices, events } = await setup(t, undefined, playbook)
  assert.equal(run.status().covering, undefined)
  assert.throws(
    () => run.sendMessage('main', { content: 'write', receivers: ['developer@api'] }),
    /maxMembers=0.*playbook_cover/,
  )
  const start = run.sendMessage('main', { topic: 'work.started', content: 'start' })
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

  assert.throws(
    () => run.sendMessage('main', { content: 'write', receivers: ['developer@api'] }),
    /maxMembers=0.*playbook_cover/,
  )
  const post = run.sendMessage('main', { topic: 'changes.ready', content: 'patch' })
  await tick()
  assert.equal(post.sender, 'main')
  assert.equal(post.role, 'developer')
  assert.equal(run.board.read('main', post.id).role, 'developer')
  assert.equal(run.status().covering, 'developer')
  assert.equal(notices.length, 1)
  assert.match(notices[0], /Matching roles: reviewer\. .*MEMBER_QUOTA_EXCEEDED.*Playbook maxMembers=0/)
  const recorded = events.find((event) => event.postId === post.id)
  assert.equal(recorded.role, 'main')
  assert.equal(recorded.asRole, 'developer')
  assert.deepEqual(recorded.subscribers, ['main'])
  assert.throws(() => run.cover('reviewer', ' '), /reason/)
  assert.equal(run.role('main'), developer)
  assert.equal(run.cover('leader'), playbook.leader)
  assert.equal(events.at(-1).reason, undefined)
  assert.doesNotMatch(guidance({ run, id: 'main' }, ''), reference)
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
  assert.deepEqual(run.subscriptions('main'), ['reviews.approved', 'changes.ready'])
  const publish = () => run.sendMessage('developer', { topic: 'changes.ready', content: 'patch' })
  publish()
  await tick()
  assert.match(notices.shift(), /Matching roles: reviewer/)
  assert.deepEqual(calls, [])
  run.cover('leader')
  assert.deepEqual(run.subscriptions('main'), ['reviews.approved'])
  const post = publish()
  await tick()
  assert.equal(calls[0].id, 'reviewer')
  assert.ok(calls[0].input.includes(post.id))
  run.cover('reviewer', 'Reviewer unavailable')
  publish()
  await tick()
  assert.equal(calls[1].id, 'reviewer')
  assert.deepEqual(run.subscriptions('main'), ['reviews.approved'])
  run.close()
  assert.throws(() => run.cover('leader'), /abort/i)
})

test('a zero role limit requires coverage even with free Playbook slots', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.roles.get('reviewer').config.maxMembers = 0
  const { run, notices, calls, assign } = await setup(t, undefined, playbook)
  await assign('developer')
  assert.equal(run.status().covering, undefined)
  run.sendMessage('developer', { topic: 'changes.ready', content: 'patch' })
  await tick()
  assert.match(notices[0], /Matching roles: reviewer/)
  assert.deepEqual(calls, [])
  run.cover('reviewer', 'Reviewer unavailable')
  run.cover('leader')
  assert.throws(
    () => run.sendMessage('main', { content: 'review', receivers: ['reviewer@api'] }),
    /maxMembers=0.*playbook_cover/,
  )
  assert.equal(run.status().covering, undefined)
})

test('a subscription can reserve the first slot and its role name remains reusable', async (t) => {
  const playbook = await loadPlaybook(example)
  playbook.roles.get('reviewer').config.maxMembers = 1
  const { run, calls } = await setup(t, undefined, playbook)
  const author = run.sendMessage('main', { content: 'write', receivers: ['developer@api'] }).receivers[0]
  assert.throws(() => run.sendMessage(author, { topic: 'changes.ready' }))
  assert.equal(run.status().members.length, 2)
  const post = run.sendMessage(author, { topic: 'changes.ready', content: 'patch' })
  assert.throws(
    () => run.sendMessage('main', { content: 'another', receivers: ['reviewer@api'] }),
    /maxMembers=1/,
  )
  assert.equal(
    run.sendMessage('main', { content: 'continue', receivers: ['reviewer'] }).receivers[0],
    'reviewer',
  )
  assert.equal(run.status().members[2].name, 'reviewer')
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    [author, 'reviewer'],
  )
  assert.ok(calls[1].input.includes(post.id))
  assert.ok(calls[1].input.includes(run.board.list('main', { query: 'continue' }).messages[0].id))
})

test('only the Playbook location and entry file participate in discovery', async (t) => {
  const root = await folder(t)
  const legacy = join(root, '.agents/teams/demo')
  const current = join(root, '.agents/playbooks/demo')
  await mkdir(legacy, { recursive: true })
  await mkdir(current, { recursive: true })
  const manifest = '---\nspec: "0.4"\nname: demo\ndescription: Test\n---\nInstructions'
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
    '---\nspec: "0.4"\nname: bad\ndescription: demo\nroles: [x]\n---\nInstructions',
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

test('plain 0.4 roles, warnings, malformed Playbooks and invalid subscriptions', async (t) => {
  const directory = await folder(t)
  const load = () => loadPlaybook({ ...example, directory })
  const define = (head, body = 'Instructions') =>
    writeFile(
      join(directory, 'PLAYBOOK.md'),
      '---\nname: patch-review\ndescription: demo\n' + head + '\n---\n' + body,
    )
  const valid = 'spec: "0.4"\nroles: [writer]'
  for (const head of [
    'spec: "0.4"\nroles: []',
    'spec: "0.4"\nroles: [leader]',
    'spec: "0.4"\nroles: [main]',
    'spec: "0.4"\nroles: [x,x]',
    valid + '\nspec: "2"',
    valid + '\nname: other',
    valid + '\nskills: [false]',
    valid + '\nboard: {}',
    valid + '\nsubscribe: [changes.ready, changes.ready]',
    'spec: "0.3"\nroles: [writer]',
    'roles: [writer]',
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
    assert.deepEqual(role.watch, [])
    assert.deepEqual(role.config, {})
  }
  const { run } = await setup(t, undefined, playbook)
  run.sendMessage('main', { content: 'task', receivers: ['writer'] })
  run.bound('writer', 'test')
  assert.equal(run.board.goals('writer')[0].text, run.goal)
  assert.equal(run.board.members('writer')[1].id, 'writer')
  await define(valid + '\nwatch: [notes.created]')
  assert.deepEqual((await load()).leader.watch, ['notes.created'])
})

test('validate local definitions, authority and role configuration', async (t) => {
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
  run.sendMessage('main', { content: 'test', receivers: ['developer'] })
  run.sendMessage('main', { content: 'test', receivers: ['reviewer'] })
  for (const id of ['main', 'reviewer', 'developer'])
    assert.match(guidance({ run, id }, ''), /Ask before publishing/)
  await writeFile(join(role, 'config.json'), '{"command":"untrusted"}')
  await assert.rejects(load(), /config.json.*command/)
  await writeFile(join(role, 'config.json'), '{"maxMembers":-1}')
  await assert.rejects(load(), /config.json.*maxMembers/)
  await writeFile(join(role, 'config.json'), '{}')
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
  assert.equal(board.list('main').messages.length, 2)
  assert.match(guidance({ run, id: 'main' }, ''), /write_goal/)
  const instructions = guidance({ run, id: 'developer' }, '')
  assert.match(instructions, /read_goals.*read_members/)
  assert.doesNotMatch(instructions, /write_goal/)
  await tick()
  assert.deepEqual(calls, [])
  assert.deepEqual(notices, [])
  run.close()
  assert.throws(() => board.addGoal('main', 'late'), /abort/i)
  assert.throws(() => board.goals('main'), /abort/i)
  assert.throws(() => board.members('main'), /abort/i)
})

test('read shared messages without side effects and reject empty content', async (t) => {
  const { run, calls, assign } = await setup(t)
  await assign('developer', 'reviewer')
  const b = run.board
  for (const content of [undefined, '', ' '])
    assert.throws(() => run.sendMessage('developer', { content }))
  const post = run.sendMessage('reviewer', { topic: 'reviews.approved', content: 'Original wording' })
  post.content = 'changed'
  const result = b.list('main', { query: 'original' })
  assert.equal(result.messages[0].preview, 'Original wording')
  assert.equal(b.read('developer', post.id).content, 'Original wording')
  assert.equal('input' in result.messages[0], false)
  for (let i = 0; i < 30; i++) run.sendMessage('reviewer', { content: 'item ' + i })
  const first = b.list('main')
  assert.equal(first.messages.length, 20)
  assert.equal(b.list('developer', { before: first.before }).messages.length, 13)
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
  const publish = (text) => run.sendMessage('developer', { topic: 'changes.ready', content: text })
  const first = publish('A')
  await tick()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].input.includes(first.id))
  assert.equal(run.board.read('reviewer', first.id).content, 'A')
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
  run.sendMessage('main', { content: 'first', receivers: ['developer'] })
  await tick()
  run.sendMessage('main', { content: 'second', receivers: ['developer'] })
  run.sendMessage('main', { content: 'third', receivers: ['developer'] })
  run.sendMessage('main', { content: 'independent', receivers: ['reviewer'] })
  await tick()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['developer', 'reviewer'],
  )
  gate.resolve('result')
  await tick()
  assert.equal(calls.length, 3)
  for (const m of run.board.list('main', { receiver: 'developer' }).messages.slice(1))
    assert.ok(calls[2].input.includes(m.id))
  assert.equal(notices.length, 1)
  assert.match(notices[0], /idle/)
})
test('a reply targets the original member even after another turn and cannot cross Boards', async (t) => {
  const { run, calls } = await setup(t)
  const other = await setup(t)
  const member = run.sendMessage('main', { receivers: ['developer@ui'], content: 'first' }).receivers[0]
  await tick()
  const question = run.sendMessage(member, { content: 'format?', receivers: ['main'], task: 'dates' })
  run.sendMessage('main', { receivers: [member], content: 'another task' })
  await tick()
  const answer = run.sendMessage('main', { content: 'CSV', replyTo: question.id })
  await tick()
  assert.equal(answer.task, 'dates')
  assert.equal(calls.at(-1).id, member)
  assert.ok(calls.at(-1).input.includes(answer.id))
  assert.throws(
    () => other.run.sendMessage('main', { content: 'wrong', replyTo: question.id }),
    /Unknown/,
  )
})

test('a reply finds the matching publisher after reentry without replaying work', async (t) => {
  const home = process.env.HOME
  let run
  t.after(() => {
    process.env.HOME = home
    run?.close()
  })
  process.env.HOME = await folder(t)
  const playbook = await loadPlaybook(example)
  const scope = { harness: 'codex', session: 'routing' }
  const calls = []
  const host = {
    log() {},
    notify() {},
    runners: new RunnerRegistry(({ metadata: { id } }) => ({
      async run({ input }) {
        run.received(id)
        calls.push({ id, input })
        return 'done'
      },
    })),
  }
  run = new PlaybookRun(playbook, 'Goal', host, scope)
  const api = run.sendMessage('main', { content: 'API', receivers: ['developer@api'] }).receivers[0]
  const ui = run.sendMessage('main', { content: 'UI', receivers: ['developer@ui'] }).receivers[0]
  await tick()
  const submit = (member, task) =>
    run.sendMessage(member, { topic: 'changes.ready', content: 'patch', task })
  submit(ui, 'export')
  submit(api, 'export')
  submit(ui, 'import')
  await tick()
  run.close()
  calls.length = 0
  run = new PlaybookRun(playbook, 'Goal', host, scope)
  await tick()
  assert.deepEqual(calls, [])
  const reply = async (ref, target) => {
    const post = run.sendMessage('reviewer', {
      topic: 'reviews.changes_requested',
      content: 'fix',
      ...ref,
    })
    await tick()
    assert.deepEqual(
      calls.filter((c) => c.input.includes(post.id)).map((c) => c.id),
      [target],
    )
  }
  await reply({ task: 'import' }, ui)
  await reply({ task: 'export' }, api)
  await reply({ task: 'unknown' }, api)
  run.fault(ui, 'disconnected')
  const failure = run.sendMessage('reviewer', {
    topic: 'reviews.changes_requested',
    content: 'late finding',
    task: 'import',
  })
  await tick()
  const blocked = run.status().members.find((m) => m.id === ui)
  assert.equal(blocked.pending, 1)
  assert.ok(!calls.some((c) => c.input.includes(failure.id)))
  run.recover(ui, blocked.fault.id)
  await tick()
  assert.equal(calls.at(-1).id, ui)
  assert.ok(calls.at(-1).input.includes(failure.id))
})

test('closing cancels work and suppresses late results', async (t) => {
  const gate = Promise.withResolvers()
  const { run, calls, notices } = await setup(t, () => gate.promise)
  run.sendMessage('main', { content: 'edit', receivers: ['developer'] })
  await tick()
  run.close()
  assert.equal(calls[0].signal.aborted, true)
  gate.resolve('late result')
  await tick()
  assert.deepEqual(notices, [])
  assert.throws(
    () => run.sendMessage('developer', { topic: 'changes.ready', content: 'late' }),
    /abort/i,
  )
})
test('replacement sessions get only the latest Board references for their own member', async (t) => {
  const { run, events } = await setup(t)
  const api = run.sendMessage('main', { content: 'private task', receivers: ['developer@api'] })
    .receivers[0]
  const ui = run.sendMessage('main', { content: 'separate work', receivers: ['developer@ui'] })
    .receivers[0]
  assert.equal(run.newSessionPrompt(api, 'first'), 'first')
  // Simulate pickup before a rebind. Board references are independent of turn completion.
  await Promise.resolve()
  run.received(api)
  const older = run.board.report(api, 'old report')
  const change = run.sendMessage(api, { topic: 'changes.ready', content: 'patch body' })
  const report = run.board.report(api, 'new report')
  const other = run.board.report(ui, 'other report')
  const count = events.length
  const prompt = run.newSessionPrompt(api, 'continue')
  assert.equal(events.length, count)
  assert.ok(prompt.includes(report.id) && prompt.includes(change.id))
  assert.ok(!prompt.includes(older.id) && !prompt.includes(other.id))
  assert.doesNotMatch(prompt, /private task|patch body|report/)
  assert.match(prompt, /read_goals.*\n.*read_messages.*\n.*read_messages.*\ncontinue$/)
  assert.equal(run.newSessionPrompt(ui, 'first'), 'first')
  await tick()
})

test('a failure and many independent turns leave dispatch available', async (t) => {
  const { run, notices, calls } = await setup(t, async () => {
    if (calls.length === 1) throw new Error('lost session')
    return 'done'
  })
  for (let i = 0; i < 40; i++) {
    run.sendMessage('main', { content: 'independent task ' + i, receivers: ['developer'] })
    await tick()
  }
  assert.match(notices[0], /lost session/)
  assert.equal(calls.length, 40)
  assert.deepEqual(run.status().loops, [])
})

test('a self-subscribed role excludes only the author and reads never wake members', async (t) => {
  const playbook = await loadPlaybook(example)
  const reviewer = playbook.roles.get('reviewer')
  reviewer.watch.push('reviews.approved')
  reviewer.config.maxMembers = 2
  const { run, calls, events } = await setup(t, undefined, playbook)
  const first = run.sendMessage('main', { content: 'check API', receivers: ['reviewer@api'] })
    .receivers[0]
  const second = run.sendMessage('main', { content: 'check UI', receivers: ['reviewer@ui'] })
    .receivers[0]
  await tick()
  const states = () => run.status().members.map(({ id, phase }) => [id, phase])
  const idle = states()
  const own = run.sendMessage(first, { topic: 'reviews.approved', content: 'first' })
  run.board.read('main', own.id)
  assert.deepEqual(run.subscriptions(first), reviewer.watch)
  assert.deepEqual(run.subscriptions(second), [])
  assert.deepEqual(run.subscriptions('main'), ['reviews.approved'])
  assert.throws(() => run.board.list('reviewer'), { code: 'UNKNOWN_MEMBER' })
  await tick()
  assert.deepEqual(states(), idle)
  assert.equal(calls.length, 2)
  const peer = run.sendMessage(second, { topic: 'reviews.approved', content: 'second' })
  await tick()
  assert.deepEqual(
    calls.filter((c) => c.input.includes(peer.id)).map((c) => c.id),
    [first],
  )
  assert.deepEqual(
    events
      .filter((e) => e.type === 'board.published' && e.topic === 'reviews.approved')
      .map((e) => e.subscribers),
    [['main'], ['main', first]],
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

test('main reviews active work and replies to the original sender', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const work = Promise.withResolvers()
  const { run, notices } = await setup(t, () => work.promise)
  const id = run.sendMessage('main', { content: 'Check', receivers: ['developer@api'] }).receivers[0]
  await tick()
  t.mock.timers.tick(599_999)
  assert.deepEqual(notices, [])
  t.mock.timers.tick(1)
  assert.match(notices.shift(), /review open goals/)
  assert.equal(run.mainReminderDue, true)
  run.board.members('main')
  assert.equal(run.mainReminderDue, false)
  const question = run.sendMessage(id, { receivers: ['main'], content: 'Publish?' })
  work.resolve('blocked')
  await tick()
  assert.equal(run.busy, false)
  assert.ok(notices.some((n) => n.includes(question.id)))
  notices.length = 0
  run.sendMessage('main', { replyTo: question.id, content: 'No' })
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
  const id = run.sendMessage('main', { content: 'write', receivers: ['developer@api'] }).receivers[0]
  await tick()
  const batch = run.status().members[1].current.batchId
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
  assert.match(run.takeReminder(id), /post_message/)
  assert.equal(run.takeReminder(id), undefined)
  t.mock.timers.tick(60_000)
  assert.throws(() => run.progress(id, 'stale', 'not shared'), /received/)
  const post = run.progress(id, batch, 'Checking tests')
  assert.equal(post.kind, 'progress')
  assert.equal(post.createdAt, run.board.members('main')[1].lastProgressAt)
  assert.equal(post.content, 'Checking tests')
  run.progress('main', undefined, 'Reviewing tests')
  assert.deepEqual(
    run.board.list('main', { query: 'tests', kind: 'progress', sender: id }).messages.map((m) => m.id),
    [post.id],
  )
  assert.equal(run.board.list(id, { kind: 'message' }).messages.length, 1)
  assert.ok(
    events
      .filter((e) => e.type === 'board.published' && e.kind === 'progress')
      .every((e) => e.subscribers.length === 0),
  )
  t.mock.timers.tick(9 * 60_000)
  assert.equal(beats().length, 1)
  t.mock.timers.tick(60_000)
  assert.equal(beats().length, 2)
  run.progress(id, batch, 'Tests passed')
  assert.equal(run.takeReminder(id), undefined)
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
      run.sendMessage(role.id, {
        topic: role.id === 'developer' ? 'changes.ready' : 'reviews.changes_requested',
        content: 'check',
      })
    return 'done'
  })
  run.sendMessage('main', { content: 'begin', receivers: ['developer'] })
  await tick()
  assert.equal(calls.length, 9)
  assert.equal(events.filter((e) => e.type === 'loop.warning').length, 2)
  assert.ok(notices.some((n) => n.includes('SUSPECTED_LOOP')))
  const [held] = run.status().loops
  assert.equal(held.repetitions, 5)
  assert.equal(held.to, 'reviewer')
  assert.equal(run.board.read('main', held.postId).kind, 'message')
  assert.equal(run.busy, false)
  t.mock.timers.tick(600_000)
  assert.equal(run.mainReminderDue, true)
  relay = false
  run.sendMessage('main', { content: 'another task', receivers: ['reviewer'] })
  await tick()
  assert.ok(
    calls.at(-1).input.includes(run.board.list('main', { query: 'another task' }).messages[0].id),
  )
  run.resolveLoop(held.id, 'resume')
  await tick()
  assert.ok(calls.at(-1).input.includes(held.postId))
  assert.throws(() => run.resolveLoop(held.id, 'resume'), { code: 'UNKNOWN_LOOP' })
  relay = true
  run.sendMessage('main', { content: 'new task', receivers: ['developer'] })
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
