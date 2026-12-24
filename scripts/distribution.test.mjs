import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stage, stageCodex } from './distribution.mjs'
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'

test('Git releases preserve previous versions and bind each install to its built commit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teamwork-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const plugin = join(root, 'plugin')
  mkdirSync(join(plugin, 'dist'), { recursive: true })
  const pkg = JSON.parse(readFileSync('plugins/dsh/package.json', 'utf8'))
  function build(version, history) {
    const dir = mkdtempSync(join(root, 'repo-'))
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({ ...pkg, version }))
    writeFileSync(join(plugin, pkg.main), '// ' + version)
    writeFileSync(join(plugin, pkg.dsh.bundle.patch), '[]')
    const index = stage(dir, plugin, 'a'.repeat(40), history)
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    const sha = git('rev-parse', 'dist-dsh')
    const saved = JSON.parse(git('show', 'gh-pages:index.json'))
    assert.deepEqual(saved, index)
    const entry = parseMarketIndex(saved, 'https://example.org/index.json').plugins[0]
    assert.equal(
      marketInstallTarget(entry.name, entry.versions[0]).spec,
      'git+https://github.com/compforge/teamwork.git#' + sha,
    )
    assert.equal(entry.versions[0].engines.dsh, pkg.engines.dsh)
    assert.ok(entry.metadata.keywords.includes('board'))
    assert.deepEqual(git('ls-tree', '-r', '--name-only', sha).split('\n'), [
      'cordis.patch.yml',
      'dist/plugin.js',
      'package.json',
    ])
    const manifest = JSON.parse(git('show', sha + ':package.json'))
    assert.equal(manifest.repository.directory, 'plugins/dsh')
    assert.equal(manifest.repository.url, 'https://github.com/compforge/teamwork.git')
    assert.equal(manifest.scripts, undefined)
    assert.equal(manifest.devDependencies, undefined)
    assert.equal(manifest.version, version)
    assert.deepEqual(manifest.dependencies, pkg.dependencies)
    return { dir, git, sha, versions: entry.versions }
  }
  const first = build('0.1.0')
  const next = build('0.2.0', first.dir)
  assert.deepEqual(next.versions.slice(1), first.versions)
  assert.equal(next.git('rev-parse', 'dist-dsh^'), first.sha)
  assert.equal(next.git('show', first.sha + ':dist/plugin.js'), '// 0.1.0')
  const retry = build('0.2.0', next.dir)
  assert.equal(retry.sha, next.sha)
  assert.equal(retry.git('rev-parse', 'gh-pages'), next.git('rev-parse', 'gh-pages'))
  assert.throws(() => build('0.1.0', next.dir), /newer plugin version/)
})

test('Codex marketplace ships the bundled plugin and preserves the released version', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teamwork-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function release(history) {
    const dir = mkdtempSync(join(root, 'repo-'))
    stage(dir, 'plugins/dsh', 'b'.repeat(40))
    const sha = stageCodex(dir, 'dist/codex', 'b'.repeat(40), history)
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
