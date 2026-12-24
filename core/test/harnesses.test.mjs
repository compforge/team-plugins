import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPlaybook, resolveHarnesses, codexHome, roleConfig } from '../dist/index.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'named-harnesses-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'config.json')
  const pb = await loadPlaybook({
    directory: 'examples/patch-review',
    name: 'patch-review',
    source: 'project',
  })
  const resolve = async (config, host = 'codex') => {
    await writeFile(file, JSON.stringify(config))
    return resolveHarnesses(structuredClone(pb), host, { file })
  }
  return { pb, file, resolve }
}

test('names resolve locally and host defaults remain independent of same-name overrides', async (t) => {
  const { pb, file, resolve } = await fixture(t)
  const current = process.env.CODEX_HOME
  const name = 'codex'
  const named = { name, type: 'codex', env: { CODEX_HOME: '/example/second' }, command: ['codex-acp'] }
  const harnesses = [named]
  const defaults = await resolveHarnesses(pb, 'codex', { file })
  assert.equal(defaults.get('developer').codexHomeId, codexHome().id)
  pb.roles.get('developer').config = { harness: name, models: ['keep'] }
  pb.roles.get('reviewer').config = { harness: 'native' }
  const fallback = await resolve({})
  assert.equal(fallback.get('developer').backend, 'codex-app-server')
  const native = await resolve({ harnesses })
  const selected = native.get('developer')
  assert.equal(selected.backend, 'codex-app-server')
  assert.equal(selected.name, name)
  assert.equal(selected.env.CODEX_HOME, '/example/second')
  assert.notEqual(selected.fingerprint, native.get('reviewer').fingerprint)
  assert.equal(native.get('reviewer').env, undefined)
  assert.equal(native.get('reviewer').codexHomeId, codexHome().id)
  assert.equal(process.env.CODEX_HOME, current)
  const acp = await resolve({ harnesses }, 'dsh')
  assert.equal(acp.get('developer').backend, 'acp')
  assert.equal(acp.get('reviewer').backend, 'dsh')
  assert.deepEqual(acp.get('developer').command, named.command)
  await writeFile(
    file,
    JSON.stringify({
      harnesses: [{ ...named, name: 'another' }],
      roles: { 'patch-review/developer': { harness: 'another' } },
    }),
  )
  await resolveHarnesses(pb, 'codex', { file })
  assert.deepEqual(pb.roles.get('developer').config, { harness: 'another', models: ['keep'] })
  assert.throws(() => roleConfig({ env: { CODEX_HOME: '/other' } }), /Unknown/)
})

test('reject ambiguous names, unsupported native isolation and unusable adapters before opening', async (t) => {
  const { resolve, pb } = await fixture(t)
  const codex = { name: 'two', type: 'codex' }
  for (const [harnesses, error] of [
    [{ codex: ['program'] }, /array of named entries/],
    [[codex, codex], /Duplicate harness two/],
    [[{ ...codex, name: 'native' }], /reserved/],
    [[{ ...codex, type: '' }], /nonempty/],
    [[{ ...codex, env: { CODEX_HOME: 'relative' } }], /absolute/],
    [[{ ...codex, env: { X: 7 } }], /environment/],
    [[{ ...codex, command: [] }], /command/],
    [[{ ...codex, token: 'secret' }], /Unknown field/],
  ])
    await assert.rejects(resolve({ harnesses }), error)
  pb.roles.get('developer').config = { harness: 'two' }
  await assert.rejects(resolve({}), /unknown harness two/)
  await assert.rejects(resolve({ harnesses: [codex] }, 'dsh'), /requires an ACP command/)
  await assert.rejects(
    resolve({ harnesses: [{ name: 'two', type: 'dsh', env: { MODE: 'other' } }] }, 'dsh'),
    /cannot isolate/,
  )
  pb.roles.get('developer').config.maxMembers = 0
  assert.equal((await resolve({})).has('developer'), false)
})

test('session fingerprint tracks effective environment and adapter argv independent of key order', async (t) => {
  const { resolve, pb } = await fixture(t)
  pb.roles.get('developer').config = { harness: 'script' }
  const fingerprint = async (env, command = ['adapter']) =>
    (await resolve({ harnesses: [{ name: 'script', type: 'script', command, env }] })).get('developer')
      .fingerprint
  const first = await fingerprint({ B: '2', A: '1' })
  assert.equal(await fingerprint({ A: '1', B: '2' }), first)
  assert.notEqual(await fingerprint({ A: '1', B: '3' }), first)
  assert.notEqual(await fingerprint({ A: '1', B: '2' }, ['adapter', 'other']), first)
})

test('built-ins use the matching type, named variants inherit the adapter and explicit commands win', async (t) => {
  const { pb, file } = await fixture(t)
  const developer = pb.roles.get('developer')
  const reviewer = pb.roles.get('reviewer')
  developer.config = { harness: 'codex' }
  reviewer.config = { harness: 'codex2' }
  const adapters = new Map([
    ['codex', () => ['/bin/codex-acp']],
    ['dsh', () => ['dsh', '--profile', 'acp']],
  ])
  const options = { file, adapters }
  await writeFile(
    file,
    JSON.stringify({
      harnesses: [{ name: 'codex2', type: 'codex', env: { CODEX_HOME: '/opt/second' } }],
    }),
  )
  const targets = await resolveHarnesses(pb, 'dsh', options)
  assert.deepEqual(targets.get('developer').command, ['/bin/codex-acp'])
  assert.deepEqual(targets.get('reviewer').command, ['/bin/codex-acp'])
  assert.equal(targets.get('reviewer').env.CODEX_HOME, '/opt/second')
  adapters.set('codex', () => undefined)
  await assert.rejects(resolveHarnesses(pb, 'dsh', options), /Install the codex adapter/)
  await writeFile(
    file,
    JSON.stringify({ harnesses: [{ name: 'codex', type: 'codex', command: ['explicit'] }] }),
  )
  reviewer.config = {}
  const explicit = await resolveHarnesses(pb, 'dsh', options)
  assert.deepEqual(explicit.get('developer').command, ['explicit'])
  assert.equal(explicit.get('reviewer').backend, 'dsh')
})
