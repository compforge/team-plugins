import { spawnSync } from 'node:child_process'
import { mkdtempSync, cpSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const workspace = mkdtempSync(join(tmpdir(), 'teamwork-smoke-'))
const home = join(workspace, 'home')
const plugin = process.argv[2] ?? fileURLToPath(new URL('../', import.meta.url))
const patch = fileURLToPath(new URL('script.patch.yml', import.meta.url))
function dsh(...args) {
  const result = spawnSync('dsh', args, {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      CI: 'true',
      COREPACK_HOME: process.env.COREPACK_HOME || join(process.env.HOME, '.cache/node/corepack'),
    },
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr + '\n' + result.stdout)
  return result.stdout
}
try {
  cpSync(
    new URL('../../../examples/patch-review/', import.meta.url),
    join(workspace, '.agents/playbooks/patch-review'),
    { recursive: true },
  )
  dsh('headless', '--dump-config')
  dsh('plugin', '--profile', 'headless', 'add', plugin)
  const result = dsh('headless', '--patch', patch, '--json', 'Use patch-review to add dates')
  for (const token of [
    'playbook_activate',
    'playbook_delegate',
    'playbook_status',
    'Returned to Leader',
  ])
    assert.ok(result.includes(token), result.slice(-1200))
  console.log('DSH headless loaded the bundle and completed the review cycle.')
} finally {
  rmSync(workspace, { recursive: true, force: true })
}
