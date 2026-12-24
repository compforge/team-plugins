import test from 'node:test'
import assert from 'node:assert/strict'
import { MemberProbes } from '../dist/runtime/controllers/member/probe.js'
import { activity, busy, condition, idle, initialStatus, silent } from '../dist/runtime/member.js'

test('probes run once per request, deduplicate by kind and cancel independently', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = Promise.withResolvers()
  const other = Promise.withResolvers()
  const first = t.mock.fn(() => old.promise)
  const second = t.mock.fn(() => other.promise)
  const checks = new MemberProbes(
    [
      { kind: 'a', probe: first },
      { kind: 'b', probe: second },
    ],
    assert.fail,
  )
  const results = []
  const record = (result) => results.push(result.reason)
  const a = checks.run('a', 100, record)
  const b = checks.run('b', 200, record)
  await checks.run('a', 100, record)
  assert.equal(first.mock.callCount(), 1)
  assert.equal(second.mock.callCount(), 1)
  checks.cancel('a')
  assert.ok(first.mock.calls[0].arguments[0].aborted)
  assert.ok(!second.mock.calls[0].arguments[0].aborted)
  t.mock.timers.tick(150)
  assert.deepEqual(results, [])
  old.resolve({ status: 'False', reason: 'Stale' })
  other.resolve({ status: 'True', reason: 'Current' })
  await Promise.all([a, b])
  t.mock.timers.tick(600000)
  assert.deepEqual(results, ['Current'])
  assert.equal(first.mock.callCount(), 1)
  assert.equal(second.mock.callCount(), 1)
})

test('ending silence clears only health evidence, leaving unrelated conditions intact', () => {
  const time = new Date().toISOString()
  const state = initialStatus(time)
  const other = condition(state, 'Connected', 'True', 'Reachable', time)
  other.lastProbeTime = time
  for (const end of [
    () => activity(state, { kind: 'model', startedAt: time }, time),
    () => idle(state, time),
  ]) {
    busy(state, time)
    silent(state, time)
    condition(state, 'Healthy', 'Unknown', 'ProbeTimeout', time).lastProbeTime = time
    end()
    assert.deepEqual(
      state.conditions.filter((c) => c.lastProbeTime),
      [other],
    )
    assert.ok(!state.conditions.some((c) => c.type === 'Silent'))
  }
})
