import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { discover, guidance, loadPlaybook, PlaybookRun } from '../dist/index.js'

const manifest = '---\nname: demo\ndescription: Test\nroles: [editor]\n---\nLead'
const role = '---\ndescription: Edit\n---\n'
const writer = (name, topic) =>
  `---\nname: ${name}\ndescription: Report\noperation: write\ntopic: ${topic}\ninput: {type: object}\n---\nPublish`
const book = (root) => join(root, '.agents/playbooks/demo')
async function put(root, path, body) {
  const file = join(book(root), path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, body)
}
async function fixture(t) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'overlay-')))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const home = join(parent, 'home')
  const repo = join(parent, 'repo')
  const cwd = join(repo, 'app')
  await mkdir(cwd, { recursive: true })
  await put(home, 'PLAYBOOK.md', manifest)
  await put(home, 'roles/editor/ROLE.md', role + 'Edit')
  const load = async () => {
    const { entries, errors } = await discover(cwd, home)
    assert.deepEqual(errors, [])
    assert.equal(entries.length, 1)
    return loadPlaybook(entries[0])
  }
  return { parent, home, repo, cwd, load }
}

test('canonical cwd through nearest Git root, otherwise cwd only, then user', async (t) => {
  const { parent, home, repo, cwd, load } = await fixture(t)
  assert.equal((await discover(home, home)).entries[0].layers.length, 1)
  await put(parent, 'PLAYBOOK.md', 'out of scope')
  await put(repo, 'config.json', '{"maxGoals":2}')
  await put(cwd, 'roles/editor/config.json', '{"maxMembers":0}')
  assert.deepEqual((await load()).config, {})
  await mkdir(join(parent, '.git'))
  await writeFile(join(repo, '.git'), 'gitdir: elsewhere')
  const alias = join(parent, 'alias')
  await symlink(cwd, alias)
  const { entries } = await discover(alias, home)
  assert.deepEqual(entries[0].layers, [
    { source: 'project', directory: book(cwd) },
    { source: 'project', directory: book(repo) },
    { source: 'user', directory: book(home) },
  ])
  const playbook = await loadPlaybook(entries[0])
  assert.equal(playbook.directory, book(cwd))
  assert.equal(playbook.description, 'Test')
  assert.deepEqual(playbook.config, { maxGoals: 2 })
  assert.deepEqual(playbook.roles.get('editor').config, { maxMembers: 0 })
})

test('an inaccessible catalog root prevents activation with incomplete layers', async (t) => {
  const { home, cwd } = await fixture(t)
  const root = dirname(book(cwd))
  await mkdir(dirname(root))
  await writeFile(root, 'not a directory')
  const blocked = await discover(cwd, home)
  assert.deepEqual(blocked.entries, [])
  assert.match(blocked.errors[0], /ENOTDIR/)
  await rm(root)
  await symlink('missing', root)
  const dangling = await discover(cwd, home)
  assert.deepEqual(dangling.entries, [])
  assert.match(dangling.errors[0], /ENOENT/)
  assert.deepEqual((await discover(home, cwd)).entries, [])
})

test('a malformed manifest does not block an unrelated Playbook', async (t) => {
  const { cwd, home } = await fixture(t)
  await put(cwd, '../bad/PLAYBOOK.md', 'invalid')
  const { entries, errors } = await discover(cwd, home)
  assert.match(errors[0], /bad\/PLAYBOOK.md/)
  assert.equal((await loadPlaybook(entries[0])).name, 'demo')
})

test('only effective definitions are validated and distinct tool files contribute writers', async (t) => {
  const { cwd, repo, home, load } = await fixture(t)
  await mkdir(join(repo, '.git'))
  await put(home, 'PLAYBOOK.md', 'invalid shadowed manifest')
  await put(repo, 'PLAYBOOK.md', manifest.replace('roles:', 'subscribe: [notes.sent]\nroles:'))
  await put(repo, 'roles/editor/ROLE.md', 'invalid')
  await put(cwd, 'roles/editor/ROLE.md', role + 'Project editor')
  await put(home, 'config.json', '{"maxGoals":9,"maxMembers":1}')
  await put(repo, 'config.json', '{"maxGoals":4}')
  await put(home, 'roles/editor/config.json', '{"profile":"fast"}')
  await put(cwd, 'roles/editor/config.json', '{}')
  await put(home, 'authority/act.md', 'Act')
  await put(home, 'authority/consult.md', 'Ask')
  await put(cwd, 'authority/consult.md', '')
  await put(home, 'roles/editor/tools/send.md', 'invalid')
  await put(cwd, 'roles/editor/tools/send.md', writer('send', 'notes.sent'))
  await put(home, 'roles/editor/tools/save.md', writer('save', 'notes.saved'))
  await put(home, 'roles/unused/tools/send.md', 'invalid')
  const playbook = await load()
  const editor = playbook.roles.get('editor')
  assert.deepEqual(playbook.config, { maxGoals: 4 })
  assert.deepEqual(editor.config, {})
  assert.equal(editor.instructions, 'Project editor')
  assert.deepEqual([...editor.writers.keys()], ['save', 'send'])
  assert.match(playbook.authority, /act:\nAct/)
  assert.doesNotMatch(playbook.authority, /consult:\nAsk/)
  assert.deepEqual(
    playbook.files.find((f) => f.path === 'authority/consult.md'),
    { path: 'authority/consult.md', source: 'project', layer: 0 },
  )
  assert.ok(!playbook.files.some((f) => f.path.includes('unused')))
  await put(cwd, 'roles/editor/tools/send.md', writer('send', 'notes.changed'))
  await assert.rejects(load(), /no writer for notes.sent/)
  await put(cwd, 'roles/editor/tools/send.md', writer('send', 'notes.saved'))
  await assert.rejects(load(), /Duplicate writer/)
})

test('members receive the selected paths for logical links across layers without reference bodies', async (t) => {
  const { cwd, home, load } = await fixture(t)
  await put(
    home,
    'roles/editor/ROLE.md',
    role + '[Guide](../../references/start.md#steps) [Docs](https://example.org) `[Example](absent.md)`',
  )
  await put(home, 'references/start.md', '[Shadowed](missing.md)')
  await put(cwd, 'references/start.md', 'Private project text [Next](more/details(1).md)')
  await put(home, 'references/more/details(1).md', 'Private user text [Return](../start.md)')
  await put(cwd, 'references/unlisted.txt', 'Supplement')
  await put(cwd, 'PLAYBOOK.md', manifest + ' [More](references/more/details(1).md)')
  const playbook = await load()
  const run = new PlaybookRun(playbook, 'Goal', { log() {}, notify() {} })
  t.after(() => run.close())
  const id = run.delegate('editor', 'Edit', 'editor')
  for (const member of ['main', id]) {
    const text = guidance({ run, id: member }, '')
    assert.ok(text.includes(join(book(cwd), 'references/start.md')))
    assert.ok(text.includes(join(book(home), 'references/more/details(1).md')))
    assert.doesNotMatch(text, /Private|unlisted|Shadowed/)
  }
  assert.deepEqual(
    playbook.files
      .filter((f) => f.path.startsWith('references/'))
      .map((f) => [f.path, f.layer])
      .sort(),
    [
      ['references/more/details(1).md', 1],
      ['references/start.md', 0],
      ['references/unlisted.txt', 0],
    ],
  )
  await put(cwd, 'roles/editor/ROLE.md', role + '[Guide](../../references/more/details(1).md)')
  assert.equal(
    (await load()).roles.get('editor').links.get('references/more/details(1).md'),
    join(book(home), 'references/more/details(1).md'),
  )
})

test('Markdown cycles through directory aliases stop at the repeated file', async (t) => {
  const { cwd, home, load } = await fixture(t)
  await put(home, 'PLAYBOOK.md', manifest + ' [Guide](docs/guide.md)')
  await put(home, 'docs/guide.md', '[Next](latest/guide.md)')
  await symlink('.', join(book(home), 'docs/latest'))
  // Bound the failing traversal even if cycle detection regresses.
  await put(cwd, 'docs/latest/latest/guide.md', '[Too deep](missing.md)')
  const { links } = (await load()).leader
  assert.deepEqual([...links.keys()], ['docs/guide.md', 'docs/latest/guide.md'])
})

test('independent aliases of one Markdown file resolve links from each logical directory', async (t) => {
  const { home, load } = await fixture(t)
  await put(home, 'PLAYBOOK.md', manifest + ' [Guide](guide.md) [Alias](docs/guide.md)')
  await put(home, 'guide.md', '[Details](info.txt)')
  await put(home, 'info.txt', 'Root')
  await put(home, 'docs/info.txt', 'Docs')
  await symlink('../guide.md', join(book(home), 'docs/guide.md'))
  const { links } = (await load()).leader
  assert.equal(links.get('info.txt'), join(book(home), 'info.txt'))
  assert.equal(links.get('docs/info.txt'), join(book(home), 'docs/info.txt'))
})

test('invalid higher files never fall back, including links and malformed manifests', async (t) => {
  const { cwd, home, load } = await fixture(t)
  await put(home, 'config.json', '{}')
  await put(cwd, 'config.json', '{')
  await assert.rejects(load(), /config.json/)
  await put(cwd, 'config.json', '{}')
  await put(cwd, 'roles/editor/ROLE.md', role + '[Missing](no.md)')
  await assert.rejects(load(), /roles\/editor\/no.md/)
  await put(cwd, 'roles/editor/ROLE.md', role + '[Outside](../../%2e%2e/outside.md)')
  await assert.rejects(load(), /escapes/)
  await put(cwd, 'roles/editor/ROLE.md', 'invalid')
  await assert.rejects(load(), /ROLE.md/)
  await put(cwd, 'PLAYBOOK.md', 'invalid')
  const { entries, errors } = await discover(cwd, home)
  assert.deepEqual(entries, [])
  assert.match(errors[0], /PLAYBOOK.md/)
})

test('internal links cannot escape their layer or recurse through reference directories', async (t) => {
  const { cwd, home, load } = await fixture(t)
  await mkdir(book(cwd), { recursive: true })
  await symlink(book(home), join(book(cwd), 'roles'))
  await assert.rejects(load(), /escapes/)
  await rm(join(book(cwd), 'roles'))
  await put(cwd, 'references/guide.md', 'Details')
  await symlink('.', join(book(cwd), 'references/loop'))
  await assert.rejects(load(), /Circular/)
  await rm(join(book(cwd), 'references/loop'))
  await symlink(join(book(home), 'PLAYBOOK.md'), join(book(cwd), 'references/other.md'))
  await assert.rejects(load(), /escapes/)
})
