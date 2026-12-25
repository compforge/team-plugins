import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, cp, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import Subagents, { SubagentError } from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuery from '@deepseek-ai/dsh-session-query'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { listBoards, readBoard } from '@compforge/teamwork'
import * as plugin from '../dist/plugin.js'

import { Script, reviewScript } from './script.mjs'
function prompt(agent, text) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}
function timeZoneQuestion(messages, sender) {
  for (const message of messages) {
    if (message.source?.kind !== 'teamwork') continue
    for (const line of message.content[0].text.replace(/^Teamwork \[patch-review\] /, '').split('\n')) {
      if (!line.startsWith('{')) continue
      const post = JSON.parse(line)
      if (post.sender === sender && post.content === 'Which time zone?') return post.id
    }
  }
  assert.fail('Missing time zone question from ' + sender)
}

async function fixture(t, reply, command, providerName = 'spawn', persist = true) {
  const ctx = new Context()
  const cwd = await mkdtemp(join(tmpdir(), 'teamwork-test-'))
  const previous = process.env.HOME
  const home = join(cwd, 'home')
  process.env.HOME = home
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      if (previous === undefined) delete process.env.HOME
      else process.env.HOME = previous
    }
    await rm(cwd, { recursive: true, force: true })
  })
  await cp(
    new URL('../../../examples/patch-review/', import.meta.url),
    join(cwd, '.agents/playbooks/patch-review'),
    { recursive: true },
  )
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (persist) await ctx.plugin(Jsonl, { root: join(cwd, 'sessions') })
  await ctx.plugin(AgentLoop, {})
  if (persist) await ctx.plugin(SessionQuery)
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(Subagents)
  await ctx.plugin(Spawn, { providerName })
  if (command) {
    await mkdir(join(home, '.teamwork'), { recursive: true })
    await writeFile(
      join(home, '.teamwork/config.json'),
      JSON.stringify({
        harnesses: [{ name: 'codex', type: 'codex', command }],
        roles: { 'patch-review/developer': { harness: 'codex' } },
      }),
    )
  }
  let handle = await ctx.plugin(plugin)
  async function restart() {
    await handle.dispose()
    handle = await ctx.plugin(plugin)
  }
  const model = new Script(reply)
  ctx.llm.registerAdapter(['script'], model)
  const errors = []
  ctx.on('agent/error', ({ error }) => errors.push(String(error)))
  const leader = await ctx.agentLoop.create('leader', { provider: 'script', model: 'script' }, { cwd })
  const ids = []
  ctx.on('subagent/start', ({ id }) => ids.push(id))
  const tools = () => ctx.tools.getAll(leader).map((x) => x.name)
  assert.ok(tools().includes('remove_member'))
  assert.ok(tools().includes('write_goal'), tools().join(','))

  async function settle() {
    while (true) {
      await leader.whenIdle()
      const seq = leader.session.seq
      if (
        !(await ctx.subagents.waitForTreeWork(leader)) &&
        leader.status === 'idle' &&
        leader.session.seq === seq
      )
        break
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(leader.inbox.nextStep, [])
  }
  return { leader, errors, model, tools, ids, settle, cwd, ctx, restart }
}

test('DSH yields while a member runs and pushes its reply only once', { timeout: 10000 }, async (t) => {
  const { leader, ctx, model, settle } = await fixture(t, ({ sessionId, turn, call }) => {
    if (sessionId !== 'leader' && turn === 1)
      return call('post_message', { receivers: ['main'], content: 'Evidence from the developer' })
  })
  const gate = Promise.withResolvers()
  const stream = model.stream.bind(model)
  model.stream = async function* (request) {
    if (request.sessionId !== 'leader') await gate.promise
    yield* stream(request)
  }
  const exec = { agent: leader, signal: new AbortController().signal }
  const invoke = async (name, args = {}) =>
    JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
  assert.deepEqual(await invoke('wait_updates'), { status: 'idle' })
  await invoke('post_message', {
    playbook: 'patch-review',
    receivers: ['developer'],
    content: 'Inspect',
  })
  try {
    assert.deepEqual(await invoke('wait_updates', { seconds: 0 }), { status: 'timeout' })
    assert.deepEqual(await invoke('wait_updates'), { status: 'yield' })
  } finally {
    gate.resolve()
  }
  await settle()
  assert.deepEqual(await invoke('wait_updates'), { status: 'idle' })
  const messages = model.requests.filter((r) => r.sessionId === 'leader').at(-1).messages
  const replies = messages.filter(
    (m) => m.source?.kind === 'teamwork' && m.content[0].text.includes('Evidence from the developer'),
  )
  assert.equal(replies.length, 1)
})

test(
  'DSH probes a silent native agent in place without scheduling a new model turn',
  { timeout: 15000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
    const { leader, ctx, model, settle, ids } = await fixture(t, () => {})
    const started = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let calls = 0
    const stream = model.stream.bind(model)
    model.stream = async function* (request) {
      if (request.sessionId !== 'leader') {
        calls++
        started.resolve()
        await gate.promise
      }
      yield* stream(request)
    }
    const exec = { agent: leader, signal: new AbortController().signal }
    const invoke = async (name, args = {}) =>
      JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
    await invoke('post_message', {
      playbook: 'patch-review',
      receivers: ['developer'],
      content: 'Check',
    })
    try {
      await started.promise
      await new Promise((resolve) => setImmediate(resolve))
      t.mock.timers.tick(630000)
      await new Promise((resolve) => setImmediate(resolve))
      const { members } = await invoke('read_members')
      const health = members[1].conditions.find((c) => c.type === 'Healthy')
      assert.equal(health?.reason, 'AgentRunning', JSON.stringify(members[1].conditions))
      assert.equal(health.status, 'True')
      assert.equal(ids.length, 1)
      assert.equal(calls, 1)
    } finally {
      gate.resolve()
      await settle()
    }
  },
)

test('DSH discovers a project override and activates the user definition by name', async (t) => {
  const { leader, ctx, cwd } = await fixture(t, () => {})
  const project = join(cwd, '.agents/playbooks/patch-review')
  await cp(project, join(cwd, 'home/.agents/playbooks/patch-review'), { recursive: true })
  await rm(join(project, 'PLAYBOOK.md'))
  const exec = { agent: leader, signal: new AbortController().signal }
  const invoke = async (name, args = {}) =>
    JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
  const { entries, errors } = await invoke('playbook_list')
  assert.deepEqual(errors, [])
  assert.equal(entries.length, 1)
  assert.deepEqual(
    entries[0].layers.map((layer) => layer.source),
    ['project', 'user'],
  )
  const goal = { action: 'upsert', playbook: 'patch-review', text: 'Check edits' }
  await writeFile(join(project, 'config.json'), '{"maxGoals":-1}')
  await assert.rejects(invoke('write_goal', goal), /maxGoals/)
  await writeFile(join(project, 'config.json'), '{"maxGoals":1}')
  const { goal: first } = await invoke('write_goal', goal)
  assert.equal(first.playbook, goal.playbook)
  const { goal: updated } = await invoke('write_goal', { ...goal, id: first.id, text: 'Check tests' })
  assert.equal(updated.id, first.id)
  assert.equal(updated.text, 'Check tests')
  assert.deepEqual((await invoke('read_goals')).goals, [updated])
  await assert.rejects(invoke('write_goal', { action: 'upsert', text: 'Another goal' }), /maxGoals/)
})

test('DSH reopens the Board only for the same root session', async (t) => {
  const { leader, ctx, cwd, ids, restart } = await fixture(t, () => {})
  const other = await ctx.agentLoop.create('other', { provider: 'script', model: 'script' }, { cwd })
  const invoke = async (agent, name, args = {}) =>
    JSON.parse(
      await ctx.tools.get(name, agent).execute(args, { agent, signal: new AbortController().signal }),
    )
  const goal = { action: 'upsert', playbook: 'patch-review', text: 'Review changes' }
  const first = await invoke(leader, 'write_goal', goal)
  {
    const { properties } = ctx.tools.get('read_messages', leader).parameters
    for (const key of ['sender', 'role', 'topic', 'before', 'after', 'limit']) assert.ok(properties[key])
    assert.ok(!properties.member)
    assert.ok(!properties.key)
    const post = ctx.tools.get('post_message', leader).parameters.properties
    assert.ok(post.topic && !post.key)
  }
  const stale = ctx.tools.get('post_message', leader)
  const { message: post } = await invoke(leader, 'post_message', {
    kind: 'progress',
    where: 'src/app.ts',
    content: 'Reviewed imports',
  })
  await restart()
  await invoke(other, 'write_goal', goal)
  assert.deepEqual((await invoke(other, 'read_messages')).messages, [])
  assert.deepEqual((await invoke(leader, 'read_goals')).goals, [first.goal])
  const reopened = await invoke(leader, 'post_message', { content: 'Continuing review' })
  assert.notEqual(reopened.activation, first.activation)
  assert.equal((await invoke(leader, 'read_members')).members[0].progress.where, 'src/app.ts')
  await assert.rejects(
    stale.execute({ content: 'late' }, { agent: leader, signal: new AbortController().signal }),
    /Inactive Playbook binding/,
  )
  assert.deepEqual(
    (await invoke(leader, 'read_messages')).messages.map((m) => m.id),
    [post.id, reopened.message.id],
  )
  assert.deepEqual((await invoke(leader, 'read_messages', { ids: [post.id] })).messages[0], post)
  const [main] = (await invoke(leader, 'read_members')).members
  assert.equal(main.identity, 'patch-review/leader/main')
  assert.equal(main.role, 'leader')
  assert.deepEqual(ids, [])
  assert.deepEqual(
    listBoards('dsh')
      .map((board) => board.session)
      .sort(),
    [leader.id, other.id],
  )
  const saved = readBoard('dsh', leader.id, goal.playbook)
  assert.deepEqual(
    saved.messages.map((m) => m.id),
    [post.id, reopened.message.id],
  )
  assert.deepEqual(
    saved.goals.map((g) => g.text),
    [goal.text],
  )
  assert.equal(saved.activationId, reopened.activation)
})

test('DSH does not spawn a child if none of the requested models are advertised', async (t) => {
  const { leader, model, settle, cwd, ids } = await fixture(t, ({ sessionId, turn, call }) => {
    if (sessionId !== 'leader') return
    if (turn === 1)
      return call('write_goal', { action: 'upsert', playbook: 'patch-review', text: 'Inspect' })
    if (turn === 2) return call('post_message', { receivers: ['developer'], content: 'Inspect' })
  })
  await writeFile(
    join(cwd, '.agents/playbooks/patch-review/roles/developer/config.json'),
    '{"models":["absent"]}',
  )
  prompt(leader, 'Use patch-review')
  await settle()
  assert.deepEqual(ids, [])
  assert.match(JSON.stringify(model.requests.at(-1).messages), /No available model among absent/)
})

test(
  'a native member with no watches retains shared tools and its model preference',
  { timeout: 15000 },
  async (t) => {
    const { leader, model, settle, cwd, ids, restart } = await fixture(
      t,
      ({ sessionId, turn, call }) => {
        if (sessionId !== 'leader') return turn === 1 ? call('read_members', {}) : undefined
        if (turn === 1)
          return call('write_goal', {
            action: 'upsert',
            playbook: 'patch-review',
            text: 'Inspect patch',
          })
        if (turn === 2) return call('post_message', { receivers: ['developer'], content: 'Inspect' })
      },
    )
    const directory = join(cwd, '.agents/playbooks/patch-review/roles')
    await writeFile(join(directory, 'reviewer/ROLE.md'), '---\ndescription: Review\n---\nReview changes')
    model.listModels = async (provider) => ['script', 'small'].map((id) => ({ provider, id, name: id }))
    await writeFile(
      join(directory, 'developer/config.json'),
      '{"harness":"dsh","models":["absent","small","script"]}',
    )
    await writeFile(
      join(directory, 'developer/ROLE.md'),
      '---\ndescription: Inspect a patch\n---\nReport observations to the Leader.',
    )
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    const member = model.requests.find((r) => r.sessionId === ids[0])
    assert.ok(member.tools.some((t) => t.name === 'post_message'))
    const response = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    assert.match(JSON.stringify(response.messages.at(-1)), /patch-review\/leader\/main/)
    for (const name of ['read_members', 'read_goals', 'read_messages'])
      assert.ok(member.tools.some((tool) => tool.name === name))
    assert.ok(
      !member.tools.some(
        (tool) =>
          tool.name === 'write_goal' || tool.name === 'remove_member' || tool.name === 'wait_updates',
      ),
    )
    assert.equal(member.model, 'small')
    await restart()
    const events = (await readFile(join(cwd, 'home/.teamwork/sessions/dsh/leader/events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(JSON.parse)
    assert.equal(events.find((e) => e.type === 'member.bound').model, 'small')
  },
)

test(
  'a missing wakeup provider rejects activation before changing the root session',
  { timeout: 15000 },
  async (t) => {
    const { leader, model, settle, ids, tools } = await fixture(
      t,
      (req) => (req.turn === 1 ? reviewScript(req) : undefined),
      undefined,
      'unused',
    )
    prompt(leader, 'Use patch-review')
    await settle()
    assert.deepEqual(ids, [])
    assert.ok(tools().includes('write_goal'))
    assert.ok(tools().includes('post_message'))
    assert.deepEqual(listBoards('dsh'), [])
    assert.match(
      JSON.stringify(model.requests.at(-1).messages),
      /developer requires a local DSH spawn provider for bound Playbook tools/,
    )
  },
)

for (const scope of ['Playbook', 'role']) {
  test(
    `${scope} maxMembers=0 keeps messages and watches in the Leader session`,
    { timeout: 15000 },
    async (t) => {
      const { leader, model, settle, cwd, ids, tools, ctx } = await fixture(
        t,
        ({ turn, call }) => {
          if (turn === 1)
            return call('write_goal', { action: 'upsert', playbook: 'patch-review', text: 'Export' })
          if (turn === 2) return call('post_message', { topic: 'changes.ready', content: 'patch A' })
        },
        undefined,
        'unused',
      )
      const playbook = join(cwd, '.agents/playbooks/patch-review')
      if (scope === 'Playbook') await writeFile(join(playbook, 'config.json'), '{"maxMembers":0}')
      else {
        await writeFile(join(playbook, 'roles/developer/config.json'), '{"maxMembers":0}')
        await writeFile(
          join(playbook, 'roles/reviewer/config.json'),
          '{"maxMembers":0,"harness":"missing"}',
        )
      }
      const developer = join(playbook, 'roles/developer/ROLE.md')
      const definition = await readFile(developer, 'utf8')
      await writeFile(developer, definition.replace('---', '---\nskills: [patch-skill]'))

      prompt(leader, 'Use patch-review')
      await settle()
      const history = JSON.stringify(model.requests.at(-1).messages)
      assert.doesNotMatch(history, /Reproduce reported failures|patch-skill/)
      assert.match(history, /Matching roles: reviewer/)
      assert.deepEqual(ids, [])
      assert.ok(tools().includes('write_goal'))

      const exec = { agent: leader, signal: new AbortController().signal }
      const invoke = async (name, args) =>
        JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
      const { goal: added } = await invoke('write_goal', { action: 'upsert', text: 'Check export' })
      assert.deepEqual(
        (await invoke('write_goal', { action: 'complete', playbook: added.playbook, id: added.id }))
          .goal,
        added,
      )
      assert.deepEqual(
        (await invoke('read_goals', {})).goals.map((g) => g.text),
        ['Export'],
      )
      assert.deepEqual(
        tools().filter((name) => name.startsWith('playbook_')),
        ['playbook_list'],
      )
      const { message: update } = await invoke('post_message', {
        kind: 'progress',
        content: 'Reviewing candidate',
      })
      assert.equal(update.sender, 'main')
      assert.ok(!('role' in update))
      const filters = { kind: 'progress', sender: 'main', role: 'leader' }
      const { messages } = await invoke('read_messages', filters)
      assert.equal(messages.length, 1)
      assert.equal(messages[0].id, update.id)
      assert.match(messages[0].preview, /Reviewing candidate/)
      assert.ok(!('content' in messages[0]))
      assert.deepEqual(
        (await invoke('read_messages', { ...filters, query: 'candidate' })).messages,
        messages,
      )
      assert.deepEqual((await invoke('read_messages', { role: 'developer' })).messages, [])
      const { message: post } = await invoke('post_message', {
        topic: 'reviews.ready',
        content: 'review',
      })
      assert.equal(post.topic, 'reviews.ready')
      assert.equal(post.sender, 'main')
      const page = { sender: 'main', limit: 1 }
      const latest = await invoke('read_messages', page)
      assert.deepEqual(
        latest.messages.map((m) => m.id),
        [post.id],
      )
      const older = await invoke('read_messages', { ...page, before: latest.before })
      assert.deepEqual(older.messages, messages)
      assert.equal(older.after, update.id)
      const newer = await invoke('read_messages', { ...page, after: older.after })
      assert.deepEqual(newer.messages, latest.messages)
      assert.deepEqual((await invoke('read_messages', { ids: [update.id] })).messages[0], update)
      assert.ok(tools().includes('post_message'))
      const { sections } = await ctx.systemPrompt.assemble({ agent: leader, scope: leader })
      const restored = sections.find((section) => section.name === 'teamwork').text
      assert.match(restored, /Agree on scope/)
      assert.doesNotMatch(restored, /patch-skill|Reproduce reported failures|Inspect the exact patch/)
    },
  )
}

test(
  'A native DSH member receives a reminder on the next step of its current message',
  { timeout: 15000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
    const { leader, model, settle, ids, ctx } = await fixture(t, ({ sessionId, turn, text, call }) => {
      if (sessionId === 'leader') {
        if (turn === 1)
          return call('write_goal', { action: 'upsert', playbook: 'patch-review', text: 'Export' })
        if (turn === 2) return call('post_message', { receivers: ['developer@api'], content: 'Build' })
        return
      }
      if (turn === 1) {
        t.mock.timers.tick(1_230_000)
        return call('read_members', {})
      }
      if (turn === 2) {
        return call('post_message', { kind: 'progress', content: 'Checked input' })
      }
    })
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    const child = model.requests.filter((r) => r.sessionId === ids[0])
    assert.equal(child.length, 3)
    const reminders = (request) =>
      request.messages.filter(
        (m) => m.source?.kind === 'teamwork' && JSON.stringify(m).includes('Playbook heartbeat'),
      )
    const main = model.requests.filter((r) => r.sessionId === 'leader').at(-1)
    for (const [request, sender] of [
      [child[1], 'system:heartbeat'],
      [main, 'system:leader-heartbeat'],
    ]) {
      const messages = reminders(request)
      assert.equal(messages.length, 1)
      const text = messages[0].content[0].text.replace(/^Teamwork \[patch-review\] /, '')
      const reminder = JSON.parse(text)
      assert.equal(reminder.sender, sender)
      assert.equal(reminder.kind, 'message')
      assert.equal('source' in reminder, false)
    }
    const exec = { agent: leader, signal: new AbortController().signal }
    const result = JSON.parse(
      await ctx.tools.get('read_messages', leader).execute({ kind: 'progress' }, exec),
    )
    assert.equal(result.messages.length, 1)
    assert.equal(result.messages[0].sender, 'developer@api')
    assert.ok(!('role' in result.messages[0]))
    assert.match(result.messages[0].preview, /Checked input/)
  },
)

for (const mode of ['same task', 'no task', 'last step'])
  test('DSH delivers a busy member reply once: ' + mode, { timeout: 15000 }, async (t) => {
    let reply
    const { leader, model, settle, ids, ctx } = await fixture(t, (req) => {
      if (req.sessionId === 'leader') {
        if (req.turn === 1) return reviewScript(req)
        if (req.turn === 2)
          return req.call('post_message', {
            receivers: ['developer'],
            content: 'Build',
            task: mode === 'no task' ? undefined : 'csv',
          })
        return
      }
      if (req.turn === 1)
        return req.call('post_message', { receivers: ['main'], content: 'Which time zone?' })
      if (req.turn === 2 && mode !== 'last step') return req.call('read_members', {})
    })
    const sendReply = async (signal) => {
      if (!reply) {
        const exec = { agent: leader, signal }
        const {
          messages: [q],
        } = JSON.parse(await ctx.tools.get('read_messages', leader).execute({ receiver: 'main' }, exec))
        reply = JSON.parse(
          await ctx.tools
            .get('post_message', leader)
            .execute({ replyTo: q.id, content: 'Use UTC' }, exec),
        ).message
      }
    }
    ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
      if (agent !== leader && step === 2 && mode !== 'last step') await sendReply(signal)
      return next()
    })
    if (mode === 'last step') {
      const stream = model.stream.bind(model)
      model.stream = async function* (request) {
        if (
          request.sessionId !== 'leader' &&
          !reply &&
          model.requests.some((r) => r.sessionId === request.sessionId)
        )
          await sendReply(new AbortController().signal)
        yield* stream(request)
      }
    }
    prompt(leader, 'Use patch-review')
    await settle()
    const child = model.requests.filter((r) => r.sessionId === ids[0])
    assert.ok(reply)
    if (mode === 'same task') {
      assert.equal(ids.length, 1)
      assert.ok(JSON.stringify(child[1].messages).includes(reply.id))
      return
    }
    assert.equal(ids.length, 2)
    assert.equal(ids[0], ids[1])
    assert.ok(!JSON.stringify(child[1].messages).includes(reply.id))
    assert.ok(JSON.stringify(child.at(-1).messages).includes(reply.id))
  })

test(
  'DSH delivers every wakeup during a loop advisory and accepts new work',
  { timeout: 15000 },
  async (t) => {
    const { leader, ids, settle, ctx, model } = await fixture(t, (req) => {
      if (req.sessionId === 'leader') return req.turn <= 2 ? reviewScript(req) : undefined
      if (req.turn % 2 === 0 || req.turn > 9) return
      if (req.text.includes('You are developer'))
        return req.call('post_message', { topic: 'changes.ready', content: 'patch' })
      if (req.turn < 9)
        return req.call('post_message', { topic: 'reviews.changes_requested', content: 'revision' })
    })
    prompt(leader, 'Use patch-review')
    await settle()
    const exec = { agent: leader, signal: new AbortController().signal }
    const invoke = async (name, args = {}) =>
      JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
    assert.equal(ids.length, 10)
    assert.ok(
      model.requests.some(
        (r) => r.sessionId === 'leader' && JSON.stringify(r.messages).includes('alternating messages'),
      ),
    )
    const posts = (await invoke('read_messages', { topic: 'changes.ready' })).messages
    assert.equal(posts.length, 5)
    await invoke('post_message', { receivers: ['reviewer'], content: 'new review' })
    await settle()
    assert.equal(ids.length, 11)
    assert.equal(ids.at(-1), ids[1])
  },
)

for (const mode of ['reusable', 'no persistence', 'unavailable', 'delivery rejected']) {
  test('DSH routes answers by member ID, session mode ' + mode, { timeout: 15000 }, async (t) => {
    const { leader, model, settle, ids, ctx } = await fixture(
      t,
      ({ sessionId, turn, text, messages, call }) => {
        if (sessionId === 'leader') {
          if (turn === 1)
            return call('write_goal', { action: 'upsert', playbook: 'patch-review', text: 'Export' })
          if (turn === 2) return call('write_goal', { action: 'upsert', text: 'Choose time zone' })
          if (turn === 3)
            return call('post_message', { receivers: ['developer@api'], content: 'Build API' })
          if (messages.at(-1).source?.kind === 'user' && text.includes('Use UTC')) {
            const questionId = timeZoneQuestion(messages, 'developer@api')
            return call('post_message', { replyTo: questionId, content: 'Use UTC' })
          }
        } else if (text.includes('Use UTC') || text.includes('Fresh session for')) {
          return
        } else {
          if (turn === 1) return call('read_members', {})
          if (turn === 2) return call('read_goals', {})
          if (turn === 3) {
            return call('post_message', { kind: 'progress', content: 'Checked date formats' })
          }
          if (turn === 4)
            return call('post_message', { receivers: ['main'], content: 'Which time zone?' })
        }
      },
      undefined,
      'spawn',
      mode !== 'no persistence',
    )
    let retired
    ctx.on('subagent/start', ({ id }) => {
      const agent = ctx.agents.get(id)
      retired ??= { agent, tool: ctx.tools.get('post_message', agent) }
    })
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    const child = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    const history = JSON.stringify(child.messages)
    assert.match(history, /You are developer@api/)
    assert.match(history, /lastDeliveryAt/)
    assert.match(history, /Choose time zone/)
    assert.doesNotMatch(history, /Fresh session for/)
    assert.match(history, /createdAt/)
    const leaderText = () =>
      JSON.stringify(model.requests.filter((r) => r.sessionId === 'leader').at(-1).messages)
    assert.match(leaderText(), /developer@api.*Which time zone/)
    if (mode === 'no persistence') assert.match(leaderText(), /fresh DSH session for each new input/)
    if (mode === 'unavailable' || mode === 'delivery rejected') {
      t.mock.method(ctx.subagents, 'sendMessage', async () => {
        throw new SubagentError(
          'Delivery failed',
          mode === 'unavailable' ? 'NOT_RESUMABLE' : 'UNAUTHORIZED',
        )
      })
    }
    prompt(leader, 'Use UTC')
    await settle()
    if (mode === 'delivery rejected') {
      assert.equal(ids.length, 1)
      assert.match(leaderText(), /developer@api failed.*Delivery failed/)
      return
    }
    assert.equal(ids.length, 2)
    assert.equal(ids[0] === ids[1], mode === 'reusable')
    if (mode === 'unavailable') assert.match(leaderText(), /could not resume/)
    const answer = JSON.stringify(model.requests.filter((r) => r.sessionId === ids[1]).at(-1).messages)
    assert.match(answer, /You are developer@api/)
    assert.match(answer, /main.*Use UTC/)
    if (mode !== 'reusable') {
      await assert.rejects(
        retired.tool.execute(
          { content: 'late change' },
          { agent: retired.agent, signal: new AbortController().signal },
        ),
        /Inactive Playbook binding/,
      )
      assert.match(answer, /Fresh session for developer@api/)
      assert.match(answer, /read_messages/)
      assert.doesNotMatch(answer, /Checked date formats/)
      assert.doesNotMatch(
        JSON.stringify(model.requests.find((r) => r.sessionId === ids[1]).messages),
        /Build API/,
      )
    } else assert.doesNotMatch(answer, /Fresh session for/)
  })
}

test('Leader sees a failure when an external adapter skips MCP setup', { timeout: 20000 }, async (t) => {
  const { leader, model, settle, ids } = await fixture(
    t,
    (req) => (req.turn <= 2 ? reviewScript(req) : undefined),
    [
      process.execPath,
      fileURLToPath(new URL('../../acp/test/acp-fixture.mjs', import.meta.url)),
      '--no-mcp',
    ],
  )
  prompt(leader, 'Use patch-review')
  await settle()
  assert.equal(ids.length, 1)
  assert.match(
    JSON.stringify(model.requests.at(-1).messages),
    /developer failed.*without initializing the Teamwork MCP tools/,
  )
})

test('DSH runs two independent review rounds with no Leader relay', { timeout: 15000 }, async (t) => {
  const { leader, model, ids, tools, settle, errors } = await fixture(t, reviewScript)
  prompt(leader, 'Use patch-review to add dates')
  await settle()
  const calls = model.requests.filter((r) => r.sessionId === 'leader')
  assert.deepEqual(errors, [])
  assert.equal(
    ids.length,
    4,
    JSON.stringify(
      model.requests.map((o) => [o.sessionId, JSON.stringify(o.messages.at(-1)).slice(-500)]),
    ),
  )
  assert.notEqual(ids[0], ids[1])
  assert.deepEqual(ids.slice(0, 2), ids.slice(2))
  assert.equal(calls.length, 6, JSON.stringify(calls.map((o) => o.messages.at(-1))))
  assert.match(JSON.stringify(calls[1].messages), /Agree on scope/)
  assert.doesNotMatch(JSON.stringify(calls[1].messages), /Reproduce reported failures/)
  assert.match(JSON.stringify(calls.at(-1).messages), /All members are idle/)
  assert.match(
    JSON.stringify(model.requests.filter((r) => r.sessionId === ids[1]).at(-1).messages),
    /patch B/,
  )
  assert.ok(tools().includes('post_message'))
  assert.ok(tools().includes('read_messages'))
})
test(
  'a user decision returns to the original developer session without a continue prompt',
  { timeout: 15000 },
  async (t) => {
    const { leader, model, ids, settle } = await fixture(
      t,
      ({ sessionId, turn, text, call, messages }) => {
        if (sessionId === 'leader') {
          if (turn === 1)
            return call('write_goal', {
              action: 'upsert',
              playbook: 'patch-review',
              text: 'Filter by date',
            })
          if (turn === 2) return call('post_message', { receivers: ['developer'], content: 'Implement' })
          const last = messages.at(-1)
          if (last.source?.kind === 'user' && text.includes('UTC')) {
            const questionId = timeZoneQuestion(messages, 'developer')
            return call('post_message', { replyTo: questionId, content: 'Use UTC' })
          }
        } else if (turn === 1)
          return call('post_message', { receivers: ['main'], content: 'Which time zone?' })
      },
    )
    prompt(leader, 'Use patch-review')
    await settle()
    assert.equal(ids.length, 1)
    assert.match(
      JSON.stringify(model.requests.filter((r) => r.sessionId === 'leader').at(-1).messages),
      /developer.*Which time zone/,
    )
    prompt(leader, 'UTC')
    await settle()
    assert.deepEqual(ids, [ids[0], ids[0]])
    const last = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    assert.match(JSON.stringify(last.messages), /main.*Use UTC/)
    assert.ok(!last.tools.some((x) => x.name === 'write_goal'))
    assert.ok(last.tools.some((x) => x.name === 'post_message'))
  },
)

test('DSH steers a later turn in the same ACP session', { timeout: 20000 }, async (t) => {
  const { leader, ctx, settle, ids } = await fixture(
    t,
    ({ turn, text, call }) => {
      if (turn === 1)
        return call('write_goal', { action: 'upsert', playbook: 'patch-review', text: 'Export data' })
      if (turn === 2) return call('post_message', { receivers: ['developer'], content: 'warm up' })
      if (text.includes('ready for steer') && !text.includes('use UTC'))
        return call('post_message', { receivers: ['developer'], task: 'csv', content: 'use UTC' })
    },
    [process.execPath, fileURLToPath(new URL('../../acp/test/member.mjs', import.meta.url))],
  )
  prompt(leader, 'Use patch-review')
  await settle()
  const exec = { agent: leader, signal: new AbortController().signal }
  const invoke = async (name, args) => JSON.parse(await ctx.tools.get(name, leader).execute(args, exec))
  await invoke('post_message', { receivers: ['developer'], task: 'csv', content: 'await correction' })
  await settle()
  const { messages } = await invoke('read_messages', { receiver: 'main' })
  assert.match(messages.at(-1).preview, /received .* use UTC/)
  assert.equal(ids.length, 2)
})

test(
  'external developer uses one ACP session across two MCP review rounds',
  { timeout: 20000 },
  async (t) => {
    const { leader, model, ids, settle } = await fixture(t, reviewScript, [
      process.execPath,
      fileURLToPath(new URL('../../acp/test/acp-fixture.mjs', import.meta.url)),
    ])
    prompt(leader, 'Use patch-review')
    await settle()
    const requests = model.requests
    assert.equal(ids.length, 4, JSON.stringify(requests.at(-1).messages.slice(-3)))
    assert.equal(ids[1], ids[3])
    assert.equal(requests.filter((r) => r.sessionId === ids[0] || r.sessionId === ids[2]).length, 0)
    assert.match(
      JSON.stringify(requests.filter((r) => r.sessionId === ids[1]).at(-1).messages),
      /patch B/,
    )
    assert.match(
      JSON.stringify(requests.filter((r) => r.sessionId === 'leader').at(-1).messages),
      /reviewer.*reviews.approved/,
    )
    prompt(leader, 'Exit playbook')
    await settle()
  },
)

test('Leader can retry after an ACP handshake failure', { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teamwork-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { leader, model, settle } = await fixture(
    t,
    (request) => {
      if (request.sessionId === 'leader' && request.turn > 2) {
        if (request.messages.at(-1).source?.kind === 'user' && request.text.includes('Retry now'))
          return request.call('post_message', {
            receivers: ['developer'],
            content: 'Retry implementation',
          })
        return
      }
      return reviewScript(request)
    },
    [
      process.execPath,
      fileURLToPath(new URL('../../acp/test/acp-fixture.mjs', import.meta.url)),
      join(dir, 'attempt'),
    ],
  )
  prompt(leader, 'Use patch-review')
  await settle()
  assert.match(JSON.stringify(model.requests.at(-1).messages), /ACP member failed/)
  prompt(leader, 'Retry now')
  await settle()
  const review = model.requests.filter((r) => r.sessionId !== 'leader').at(-1)
  assert.match(JSON.stringify(review?.messages ?? []), /patch B/)
})

test(
  'reopening DSH rebinds a saved member only when new work arrives',
  { timeout: 15000 },
  async (t) => {
    const { leader, ctx, ids, settle, model, restart } = await fixture(t, () => {})
    const invoke = async (name, args = {}) =>
      JSON.parse(
        await ctx.tools
          .get(name, leader)
          .execute(args, { agent: leader, signal: new AbortController().signal }),
      )
    const goal = { action: 'upsert', playbook: 'patch-review', text: 'Verify sessions' }
    const task = { receivers: ['developer@api'], content: 'Inspect' }
    await invoke('write_goal', goal)
    await invoke('post_message', task)
    await settle()
    assert.equal(ids.length, 1)
    await restart()
    assert.deepEqual((await invoke('playbook_list')).boards, ['patch-review'])
    assert.equal((await invoke('read_members')).members.length, 2)
    assert.equal(ids.length, 1)
    const { message } = await invoke('post_message', { ...task, content: 'Check prior results' })
    await settle()
    assert.deepEqual(ids, [ids[0], ids[0]])
    const last = model.requests.filter((r) => r.sessionId === ids[0]).at(-1)
    assert.ok(last.tools.some((t) => t.name === 'post_message'))
    assert.equal(last.model, 'script')
    assert.ok(JSON.stringify(last.messages).includes(message.id))
    assert.doesNotMatch(JSON.stringify(last.messages), /Fresh session/)
  },
)

test('DSH 0.4 connects a message-only ACP seat', { timeout: 20000 }, async (t) => {
  const { leader, ctx, settle, tools } = await fixture(t, () => {}, [
    process.execPath,
    fileURLToPath(new URL('../../acp/test/acp-fixture.mjs', import.meta.url)),
  ])
  const invoke = async (name, args = {}) =>
    JSON.parse(
      await ctx.tools
        .get(name, leader)
        .execute(args, { agent: leader, signal: new AbortController().signal }),
    )
  await invoke('write_goal', { action: 'upsert', playbook: 'patch-review', text: 'check' })
  assert.ok(!tools().includes('playbook_delegate'))
  const { message } = await invoke('post_message', {
    receivers: ['developer'],
    kind: 'question',
    content: 'inspect',
  })
  await new Promise((resolve) => setImmediate(resolve))
  await settle()
  const { messages } = await invoke('read_messages', { receiver: 'main', kind: 'answer' })
  assert.equal(messages[0]?.preview, 'checked', JSON.stringify(await invoke('read_members')))
  assert.equal(
    (await invoke('read_messages', { ids: [messages[0].id] })).messages[0].replyTo,
    message.id,
  )
})

test('one DSH Leader owns two Boards and independent member sessions', async (t) => {
  const { ctx, leader, cwd, ids, settle } = await fixture(t, () => {})
  const other = 'second-review'
  const path = join(cwd, '.agents/playbooks', other)
  await cp(join(cwd, '.agents/playbooks/patch-review'), path, { recursive: true })
  const file = join(path, 'PLAYBOOK.md')
  await writeFile(file, (await readFile(file, 'utf8')).replace('name: patch-review', 'name: ' + other))
  const invoke = async (name, args = {}) =>
    JSON.parse(
      await ctx.tools
        .get(name, leader)
        .execute(args, { agent: leader, signal: new AbortController().signal }),
    )
  const teams = ['patch-review', other]
  await Promise.all(
    teams.map((playbook) =>
      invoke('post_message', {
        receivers: [playbook + '/developer/api'],
        content: 'Inspect ' + playbook,
      }),
    ),
  )
  await settle()
  assert.equal(new Set(ids).size, 2)
  const directory = await invoke('read_members')
  assert.deepEqual(
    directory.members
      .filter((m) => m.role === 'developer')
      .map((m) => m.identity)
      .sort(),
    teams.map((n) => n + '/developer/api'),
  )
  for (const playbook of teams) {
    const messages = (await invoke('read_messages', { playbook })).messages
    assert.deepEqual(
      messages.map((m) => m.preview),
      ['Inspect ' + playbook],
    )
  }
})
