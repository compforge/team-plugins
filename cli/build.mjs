import { build } from 'esbuild'
import { inspectorAssets } from './dist/assets.js'

// Use the same files as source builds. The installed command needs no checkout
// or package search path, even when invoked from a different project.
await build({
  entryPoints: ['dist/index.js'],
  outfile: 'dist/teamwork',
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: {
    js: "import { createRequire as requireFromBundle } from 'node:module'; const require = requireFromBundle(import.meta.url);",
  },
  bundle: true,
  minify: true,
  legalComments: 'eof',
  plugins: [
    {
      name: 'embed-inspector',
      setup(builder) {
        builder.onLoad({ filter: /[/\\]cli[/\\]dist[/\\]assets\.js$/ }, async () => {
          const files = Array.from(await inspectorAssets())
          return {
            contents:
              'export function inspectorAssets() { return new Map(' + JSON.stringify(files) + ') }',
          }
        })
      },
    },
  ],
})
