import { spawnSync } from 'node:child_process'
import { mkdtempSync, cpSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { listBoards, readBoard } from '@compforge/teamwork'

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
  const example = new URL('../../../examples/patch-review/', import.meta.url)
  const playbook = '.agents/playbooks/patch-review'
  cpSync(new URL('PLAYBOOK.md', example), join(home, playbook, 'PLAYBOOK.md'))
  cpSync(new URL('roles/', example), join(workspace, playbook, 'roles'), { recursive: true })
  writeFileSync(
    join(workspace, playbook, 'roles/developer/config.json'),
    JSON.stringify({ models: ['missing', 'script'] }),
  )
  dsh('headless', '--dump-config')
  dsh('plugin', '--profile', 'headless', 'add', plugin)
  const result = dsh('headless', '--patch', patch, '--json', 'Use patch-review to add dates')
  for (const token of ['write_goal', 'post_message', 'read_members', 'Returned to Leader'])
    assert.ok(result.includes(token), result.slice(-1200))
  process.env.HOME = home
  const boards = listBoards('dsh')
  assert.equal(boards.length, 1)
  const board = readBoard('dsh', boards[0].session, 'patch-review')
  assert.ok(board.messages.some((post) => post.topic === 'reviews.approved'))
  console.log('DSH headless loaded the bundle and saved the completed review on its Board.')
} finally {
  rmSync(workspace, { recursive: true, force: true })
}
