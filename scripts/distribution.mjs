import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import semver from 'semver'

const repository = 'https://github.com/compforge/teamwork'
const indexUrl = 'https://compforge.github.io/teamwork/index.json'
const json = (value) => JSON.stringify(value, null, 2) + '\n'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

// Each plugin stages only its own release history in an empty, disposable repository.
function init(directory) {
  const run = (...args) => git(directory, ...args)
  run('init', '-q', '-b', 'staging')
  run('config', 'user.name', 'github-actions[bot]')
  run('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
}

// The install root contains only built runtime files. Never ship workspace references or build hooks.
function commitFiles(directory, branch, files, history, message) {
  const run = (...args) => git(directory, ...args)
  run('read-tree', '--empty')
  for (const [path, content] of Object.entries(files)) {
    const file = join(directory, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  run('add', '--force', '--', ...Object.keys(files))
  const sha = run('commit-tree', run('write-tree'), ...(history ? ['-p', branch] : []), '-m', message)
  run('update-ref', 'refs/heads/' + branch, sha)
  return sha
}

export function stageCodex(directory, root, source, history, ref = 'refs/heads/dist-codex') {
  init(directory)
  const manifest = 'plugins/teamwork/.codex-plugin/plugin.json'
  const { version } = JSON.parse(readFileSync(join(root, manifest), 'utf8'))
  if (history) {
    git(directory, 'fetch', '-q', '--no-tags', history, ref + ':refs/heads/dist-codex')
    const latest = JSON.parse(git(directory, 'show', 'dist-codex:' + manifest)).version
    if (latest === version) return git(directory, 'rev-parse', 'dist-codex')
    if (!semver.gt(version, latest))
      throw new Error('Expected a newer Codex plugin version than ' + latest)
  }
  const files = [
    '.agents/plugins/marketplace.json',
    manifest,
    'plugins/teamwork/.mcp.json',
    'plugins/teamwork/skills/teamwork/SKILL.md',
    'plugins/teamwork/mcp/server.mjs',
    'plugins/teamwork/hooks/hooks.json',
    'plugins/teamwork/hooks/observe.mjs',
    'plugins/teamwork/THIRD_PARTY_NOTICES.txt',
  ]
  return commitFiles(
    directory,
    'dist-codex',
    Object.fromEntries(files.map((path) => [path, readFileSync(join(root, path))])),
    history,
    'teamwork-codex@' + version + ' from ' + source,
  )
}

export function stageDsh(directory, plugin, source, history, refs = 'refs/heads') {
  init(directory)
  const pkg = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))
  const { name, version, description, type, main, dsh, engines, dependencies, peerDependencies } = pkg
  const manifest = {
    name,
    version,
    description,
    type,
    main,
    dsh,
    engines,
    dependencies,
    peerDependencies,
    homepage: repository,
    repository: { type: 'git', url: repository + '.git', directory: 'plugins/dsh' },
    gitHead: source,
  }
  const run = (...args) => git(directory, ...args)
  let previous = []
  if (history) {
    run(
      'fetch',
      '-q',
      '--no-tags',
      history,
      refs + '/dist-dsh:refs/heads/dist-dsh',
      refs + '/gh-pages:refs/heads/gh-pages',
    )
    const saved = JSON.parse(run('show', 'gh-pages:index.json'))
    const current = parseMarketIndex(saved, indexUrl).plugins.find((p) => p.name === name)
    if (!current || current.versions[0].source.commit !== run('rev-parse', 'dist-dsh'))
      throw new Error('Distribution branch and market index disagree')
    const latest = current.versions[0].version
    if (version === latest) {
      return saved
    }
    if (!semver.gt(version, latest)) throw new Error('Expected a newer plugin version than ' + latest)
    previous = saved.plugins.find((p) => p.name === name).versions
  }

  const commit = (branch, files) =>
    commitFiles(directory, branch, files, history, name + '@' + version + ' from ' + source)
  const commitId = commit('dist-dsh', {
    'package.json': json(manifest),
    [main]: readFileSync(join(plugin, main)),
    [dsh.bundle.patch]: readFileSync(join(plugin, dsh.bundle.patch)),
  })
  const entry = {
    version,
    publishTimestamp: Number(run('show', '-s', '--format=%ct', commitId)),
    engines: { dsh: engines.dsh },
    source: { type: 'git', url: repository, commit: commitId },
  }
  const index = {
    format: 1,
    title: 'Compforge',
    plugins: [
      {
        name,
        title: 'Teamwork',
        description: {
          en: description,
          zh: '在一个 DSH 会话中委托团队，通过 Board 协调独立的成员会话。',
        },
        author: 'Compforge',
        homepage: repository,
        repository: { url: repository, directory: 'plugins/dsh' },
        metadata: { keywords: ['playbooks', 'agents', 'board', 'codex'] },
        versions: [entry, ...previous],
      },
    ],
  }
  const checked = parseMarketIndex(index, indexUrl).plugins[0]
  console.log('DSH install target', marketInstallTarget(name, checked.versions[0]).spec)
  commit('gh-pages', { 'index.json': json(index) })
  return index
}

/**
 * @spec Each host owns its release refs. A retry of an existing version publishes nothing.
 * @case id=codex-only,desc=DSH is unchanged,expect=Codex stages without a DSH installation or smoke test
 * @link AGENTS.md#开发验证与发布
 */
function distribute(host, output) {
  if (host !== 'codex' && host !== 'dsh') throw new Error('Expected codex or dsh')
  const dir = mkdtempSync(join(tmpdir(), 'teamwork-git-'))
  try {
    const branches = host === 'codex' ? ['dist-codex'] : ['dist-dsh', 'gh-pages']
    const remote = 'refs/remotes/origin'
    const refs = branches.map((branch) => remote + '/' + branch)
    const history =
      output && git('.', 'for-each-ref', '--format=%(refname)', ...refs) ? resolve('.') : undefined
    const source = git('.', 'rev-parse', 'HEAD')
    if (host === 'codex') stageCodex(dir, 'dist/codex', source, history, refs[0])
    else stageDsh(dir, 'plugins/dsh', source, history, remote)

    const sha = git(dir, 'rev-parse', branches[0])
    if (history && sha === git('.', 'rev-parse', refs[0])) {
      console.log(host, 'already published at', sha)
      return
    }
    console.log('Staged', host, sha, 'from', source)
    if (host === 'dsh') {
      git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/dist-dsh')
      execFileSync(
        process.execPath,
        ['plugins/dsh/test/smoke.mjs', 'git+' + pathToFileURL(dir).href + '#' + sha],
        { stdio: 'inherit' },
      )
    }
    if (output) {
      mkdirSync(output, { recursive: true })
      git(
        dir,
        'bundle',
        'create',
        resolve(output, 'release.bundle'),
        ...branches.map((b) => 'refs/heads/' + b),
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) distribute(process.argv[2], process.argv[3])
