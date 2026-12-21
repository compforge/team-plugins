import { build } from 'esbuild'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = '../../dist/codex'
const plugin = join(root, 'plugins/teamwork')
const catalog = join(root, '.agents/plugins')
await mkdir(catalog, { recursive: true })
await cp('plugin', plugin, { recursive: true })
await writeFile(
  join(catalog, 'marketplace.json'),
  JSON.stringify(
    {
      name: 'compforge-teamwork',
      interface: { displayName: 'Compforge Teamwork' },
      plugins: [
        {
          name: 'teamwork',
          source: { source: 'local', path: './plugins/teamwork' },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Productivity',
        },
      ],
    },
    null,
    2,
  ) + '\n',
)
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
