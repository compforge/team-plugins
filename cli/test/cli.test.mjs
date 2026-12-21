import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('list discovers Teams without loading members, validate checks their definitions', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'teamwork-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const team = '.agents/teams/patch-review'
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: join(cwd, 'home') },
    })
  cpSync(new URL('../../examples/patch-review', import.meta.url), join(cwd, team), { recursive: true })
  const valid = run('validate', team)
  assert.equal(valid.status, 0, valid.stderr)
  assert.match(valid.stdout, /patch-review .*2 members/)

  rmSync(join(cwd, team, 'members/reviewer/MEMBER.md'))
  const list = run('list')
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /^project\tpatch-review\t/)
  const invalid = run('validate', team)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /reviewer.*MEMBER.md/)
  assert.equal(run('validate').status, 2)
})
