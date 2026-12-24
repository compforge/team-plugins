import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stageCodex } from './distribution.mjs'

test('Codex marketplace ships the bundled plugin and preserves the released version', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teamwork-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function release(history) {
    const dir = mkdtempSync(join(root, 'repo-'))
    const sha = stageCodex(dir, 'dist/codex', 'b'.repeat(40), history)
    assert.equal(
      execFileSync('git', ['branch', '--format=%(refname:short)'], {
        cwd: dir,
        encoding: 'utf8',
      }).trim(),
      'dist-codex',
    )
    const read = (path) =>
      execFileSync('git', ['show', sha + ':' + path], {
        cwd: dir,
        encoding: 'utf8',
        maxBuffer: 10_000_000,
      })
    const fileName = '.agents/plugins/marketplace.json'
    const marketplace = JSON.parse(readFileSync(fileName, 'utf8'))
    const entry = marketplace.plugins.find((p) => p.name === 'teamwork')
    assert.equal(marketplace.name, 'teamwork')
    assert.equal(marketplace.interface.displayName, marketplace.name)
    assert.deepEqual(entry.source, {
      source: 'git-subdir',
      url: 'https://github.com/compforge/teamwork.git',
      ref: 'dist-codex',
      path: 'plugins/teamwork',
    })
    assert.equal(
      execFileSync('git', ['rev-parse', entry.source.ref], { cwd: dir, encoding: 'utf8' }).trim(),
      sha,
    )
    const base = entry.source.path + '/'
    const catalog = JSON.parse(read(fileName))
    assert.equal(catalog.name, marketplace.name)
    assert.deepEqual(catalog.plugins[0], {
      ...entry,
      source: { source: 'local', path: './' + entry.source.path },
    })
    const plugin = JSON.parse(read(base + '.codex-plugin/plugin.json'))
    assert.equal(plugin.version, JSON.parse(readFileSync('plugins/codex/package.json', 'utf8')).version)
    const hooks = JSON.parse(read(base + plugin.hooks.slice(2))).hooks
    assert.deepEqual(Object.keys(hooks).sort(), ['UserPromptSubmit'])
    assert.ok(read(base + 'hooks/observe.mjs').length > 0)
    const mcp = JSON.parse(read(base + plugin.mcpServers.slice(2)))
    assert.equal(plugin.name, catalog.plugins[0].name)
    const skill = read(base + 'skills/teamwork/SKILL.md')
    assert.match(skill, /wait_updates/)
    assert.doesNotMatch(skill, /codex_inbox|spawn_agent|followup_task/)
    const file = base + mcp.mcpServers.teamwork_leader.args[0].slice(2)
    assert.ok(read(file) === readFileSync(join('dist/codex', file), 'utf8'))
    return { dir, sha }
  }
  const first = release()
  assert.equal(release(first.dir).sha, first.sha)
})

test('Codex release bundle contains only dist-codex without a DSH build', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teamwork-codex-bundle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const head = stageCodex(root, 'dist/codex', 'c'.repeat(40))
  git('symbolic-ref', 'HEAD', 'refs/heads/dist-codex')
  const script = resolve('scripts/distribution.mjs')
  const build = () => execFileSync(process.execPath, [script, 'codex', 'out'], { cwd: root })
  cpSync('dist/codex', join(root, 'dist/codex'), { recursive: true })
  build()
  assert.match(git('bundle', 'list-heads', 'out/release.bundle'), /^[0-9a-f]+ refs\/heads\/dist-codex$/)
  git('update-ref', 'refs/remotes/origin/dist-codex', head)
  rmSync(join(root, 'out/release.bundle'))
  build()
  assert.ok(!existsSync(join(root, 'out/release.bundle')))
})
