import { build } from 'esbuild'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const root = '../../dist/codex'
const catalogPath = '.agents/plugins/marketplace.json'
const marketplace = JSON.parse(await readFile(join('../..', catalogPath), 'utf8'))
const entry = marketplace.plugins.find((plugin) => plugin.name === 'teamwork')
const plugin = join(root, entry.source.path)
await cp('plugin', plugin, { recursive: true })

// Local installs must exercise this build, even when the remote release is older.
marketplace.plugins = [{ ...entry, source: { source: 'local', path: './' + entry.source.path } }]
await mkdir(join(root, dirname(catalogPath)), { recursive: true })
await writeFile(join(root, catalogPath), JSON.stringify(marketplace, null, 2) + '\n')
await build({
  entryPoints: ['src/hook.ts'],
  outfile: join(plugin, 'hooks/observe.mjs'),
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
})
const { metafile } = await build({
  metafile: true,
  entryPoints: ['src/server.ts'],
  outfile: join(plugin, 'mcp/server.mjs'),
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  minify: true,
  banner: {
    js: "import { createRequire as requireFromBundle } from 'node:module'; const require = requireFromBundle(import.meta.url);",
  },
  legalComments: 'eof',
})

// Preserve the notices of packages actually included in the standalone server.
const dependencies = new Set()
for (const file of Object.keys(metafile.inputs)) {
  const parts = file.split('/node_modules/')
  if (parts.length === 1) continue
  const path = parts.pop()
  const name = path
    .split('/')
    .slice(0, path.startsWith('@') ? 2 : 1)
    .join('/')
  dependencies.add(parts.join('/node_modules/') + '/node_modules/' + name)
}
const notices = []
for (const dir of [...dependencies].sort()) {
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  const files = (await readdir(dir)).filter((file) =>
    /^(license|licence|notice)(\.(md|txt))?$/i.test(file),
  )
  if (!files.length) console.warn('No license file for', pkg.name, pkg.version)
  const texts = await Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')))
  notices.push([pkg.name + '@' + pkg.version, pkg.license, ...texts].join('\n'))
}
await writeFile(join(plugin, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'))
