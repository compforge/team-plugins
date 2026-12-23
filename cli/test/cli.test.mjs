import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const playbook = '.agents/playbooks/patch-review'
const example = new URL('../../examples/patch-review', import.meta.url)

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'teamwork-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: join(cwd, 'home') },
    })
  return { cwd, run }
}

test('list discovers Playbooks without loading roles, validate checks their definitions', (t) => {
  const { cwd, run } = fixture(t)
  cpSync(example, join(cwd, playbook), { recursive: true })
  const valid = run('validate', playbook)
  assert.equal(valid.status, 0, valid.stderr)
  assert.match(valid.stdout, /patch-review .*2 roles/)

  const config = join(cwd, playbook, 'config.json')
  writeFileSync(config, '{"maxMembers":-1}')
  const badConfig = run('validate', playbook)
  assert.equal(badConfig.status, 1)
  assert.match(badConfig.stderr, /config.json.*maxMembers/)
  writeFileSync(config, '{"maxMembers":0,"maxGoals":2}')
  assert.match(run('validate', playbook).stdout, /2 roles, maxMembers=0, maxGoals=2/)
  rmSync(join(cwd, playbook, 'roles/reviewer/ROLE.md'))
  const list = run('list')
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /^project\tpatch-review\t/)
  const invalid = run('validate', playbook)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /reviewer.*ROLE.md/)
  writeFileSync(
    join(cwd, playbook, 'PLAYBOOK.md'),
    '---\nspec: "0.4"\nname: patch-review\ndescription: Simple check\nroles: [developer]\n---\nInspect changes.',
  )
  writeFileSync(
    join(cwd, playbook, 'roles/developer/ROLE.md'),
    '---\ndescription: Inspect\n---\nInspect changes.',
  )
  assert.match(run('validate', playbook).stdout, /1 role, maxMembers=0/)
  assert.equal(run('validate').status, 2)
})

test('validate --name shares the catalog layers, standalone validation stays local', (t) => {
  const { cwd, run } = fixture(t)
  const home = join(cwd, 'home', playbook)
  cpSync(example, home, { recursive: true })
  writeFileSync(join(home, 'config.json'), '{"maxMembers":1}')
  mkdirSync(join(cwd, playbook), { recursive: true })
  const config = join(cwd, playbook, 'config.json')
  writeFileSync(config, '{"maxGoals":3}')
  const effective = run('validate', '--name', 'patch-review')
  assert.equal(effective.status, 0, effective.stderr)
  assert.match(effective.stdout, /2 roles, maxGoals=3/)
  assert.equal(run('validate', playbook).status, 1)
  assert.equal(run('validate', '--name', 'missing').status, 1)
  assert.equal(run('validate', '--name', 'patch-review', playbook).status, 1)
  const list = run('list')
  assert.equal(list.status, 0, list.stderr)
  assert.deepEqual(list.stdout.trim().split('\t'), [
    'project',
    'patch-review',
    realpathSync(join(cwd, playbook)),
    realpathSync(home),
  ])
  writeFileSync(config, '{"maxGoals":-1}')
  assert.match(run('validate', '--name', 'patch-review').stderr, /config.json.*maxGoals/)
})
