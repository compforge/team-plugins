import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('list discovers Playbooks without loading roles, validate checks their definitions', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'teamwork-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const playbook = '.agents/playbooks/patch-review'
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: join(cwd, 'home') },
    })
  cpSync(new URL('../../examples/patch-review', import.meta.url), join(cwd, playbook), {
    recursive: true,
  })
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
    '---\nname: patch-review\ndescription: Simple check\nroles: [developer]\n---\nInspect changes.',
  )
  writeFileSync(
    join(cwd, playbook, 'roles/developer/ROLE.md'),
    '---\ndescription: Inspect\n---\nInspect changes.',
  )
  assert.match(run('validate', playbook).stdout, /1 role, maxMembers=0/)
  assert.equal(run('validate').status, 2)
})
