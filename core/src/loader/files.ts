import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { lexer, walkTokens } from 'marked'

export interface Layer {
  source: 'project' | 'user'
  directory: string
}

export interface PlaybookFile {
  path: string
  source: Layer['source']
  layer: number
}

async function lookup(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function projectRoots(cwd: string) {
  const start = await realpath(cwd)
  const roots: string[] = []
  for (let path = start; ; path = dirname(path)) {
    roots.push(path)
    const git = await lookup(join(path, '.git'))
    if (git?.isDirectory() || git?.isFile()) return roots
    if (dirname(path) === path) return [start]
  }
}

/** @why Any unreadable root can hide policy files for any name, even one discovered earlier. */
export async function catalog(cwd: string, home: string, errors: string[]) {
  const groups = new Map<string, Layer[]>()
  const roots: Layer[] = []
  try {
    for (const directory of await projectRoots(cwd)) roots.push({ source: 'project', directory })
    roots.push({ source: 'user', directory: home })
    for (const { source, directory } of roots) {
      const agents = join(directory, '.agents')
      if ((await lookup(agents))?.isSymbolicLink()) await stat(agents)
      const root = join(agents, 'playbooks')
      if (!(await lookup(root))) continue
      for (const item of await readdir(root, { withFileTypes: true })) {
        if (!item.isDirectory() && !item.isSymbolicLink()) continue
        const layers = groups.get(item.name) ?? []
        layers.push({ source, directory: join(root, item.name) })
        groups.set(item.name, layers)
      }
    }
  } catch (error) {
    errors.push(String(error))
    groups.clear()
  }
  return groups
}

// The layer root itself can be a symlink. Check internal links even when a later
// component is absent, so a broken override cannot silently select a lower file.
async function inside(directory: string, filename: string) {
  let path = directory
  for (const component of filename.split('/')) {
    path = join(path, component)
    const info = await lookup(path)
    if (!info) return
    if (info.isSymbolicLink()) {
      path = await realpath(path)
      const rel = relative(directory, path)
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
        throw new Error(`${join(directory, filename)} escapes Playbook directory`)
    }
  }
  return path
}

/**
 * @spec Each logical path selects one whole file before parsing. Only absence permits fallback.
 * @see {@link https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.md}
 */
export class PlaybookFiles {
  readonly selected = new Map<string, PlaybookFile>()

  constructor(readonly layers: Layer[]) {}

  async optional(path: string) {
    for (const [layer, { source, directory }] of this.layers.entries()) {
      const file = await inside(directory, path)
      if (file) {
        this.selected.set(path, { path, source, layer })
        return file
      }
    }
  }

  async required(path: string) {
    const file = await this.optional(path)
    if (!file) throw new Error('Missing Playbook file: ' + path)
    return file
  }

  async references() {
    const active = new Set<string>()
    const walk = async (folder: string, layer: number) => {
      const { directory, source } = this.layers[layer]!
      const dir = await inside(directory, folder)
      if (!dir) return
      if (active.has(dir)) throw new Error('Circular Playbook directory: ' + folder)
      active.add(dir)
      for (const name of (await readdir(dir)).sort()) {
        const path = folder + '/' + name
        if (this.selected.has(path)) continue
        const file = await inside(directory, path)
        if (!file) continue
        const info = await stat(file)
        if (info.isDirectory()) await walk(path, layer)
        else if (info.isFile()) this.selected.set(path, { path, layer, source })
      }
      active.delete(dir)
    }
    for (const layer of this.layers.keys()) await walk('references', layer)
  }

  async tools(folder: string) {
    const names = new Set<string>()
    for (const { directory } of this.layers) {
      const path = await inside(directory, folder)
      if (!path) continue
      for (const name of await readdir(path)) if (name.endsWith('.md')) names.add(name)
    }
    return [...names].sort()
  }
}

export async function contents(file: string) {
  const info = await stat(file)
  if (!info.isFile() || info.size > 512 * 1024)
    throw new Error(`Expected definition file up to 512 KiB: ${file}`)
  return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))
}

/** @why Only active physical files break cycles. Independent aliases have distinct relative links. */
export async function addLinks(
  files: PlaybookFiles,
  links: Map<string, string>,
  from: string,
  text: string,
  active = new Set<string>(),
) {
  const targets = new Set<string>()
  walkTokens(lexer(text), (token) => {
    if (token.type === 'link' || token.type === 'image') targets.add(token.href)
  })
  for (const href of targets) {
    const target = href.split(/[?#]/)[0]!
    if (!target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) continue
    const local = decodeURIComponent(target)
    const path = posix.join(posix.dirname(from), local)
    if (local.includes('\\') || local.startsWith('/') || path === '..' || path.startsWith('../'))
      throw new Error(`${from}: ${target} escapes Playbook directory`)
    if (links.has(path)) continue
    const file = await files.required(path)
    if (!(await stat(file)).isFile()) throw new Error(`${from}: expected file at ${path}`)
    links.set(path, file)
    if (!path.endsWith('.md') || active.has(file)) continue
    active.add(file)
    await addLinks(files, links, path, await contents(file), active)
    active.delete(file)
  }
}
