import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stageDsh } from './distribution.mjs'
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
    const index = stageDsh(dir, plugin, 'a'.repeat(40), history)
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

test('unchanged DSH release skips smoke against the historical package', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'teamwork-dsh-retry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  stageDsh(root, 'plugins/dsh', 'd'.repeat(40))
  git('symbolic-ref', 'HEAD', 'refs/heads/dist-dsh')
  for (const ref of ['dist-dsh', 'gh-pages'])
    git('update-ref', 'refs/remotes/origin/' + ref, git('rev-parse', ref))
  mkdirSync(join(root, 'plugins/dsh'), { recursive: true })
  copyFileSync('plugins/dsh/package.json', join(root, 'plugins/dsh/package.json'))
  execFileSync(process.execPath, [resolve('scripts/distribution.mjs'), 'dsh', 'out'], { cwd: root })
  assert.ok(!existsSync(join(root, 'out/release.bundle')))
})
