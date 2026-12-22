import { readFile } from 'node:fs/promises'

export async function inspectorAssets() {
  const assets = new Map<string, string>()
  for (const name of [
    'index.html',
    'app.js',
    'session.js',
    'views.js',
    'feed.js',
    'ui.js',
    'style.css',
  ]) {
    assets.set(name, await readFile(new URL('../web/' + name, import.meta.url), 'utf8'))
  }
  assets.set('board.js', await readFile(new URL('./board.js', import.meta.url), 'utf8'))
  assets.set('marked.js', await readFile(new URL(import.meta.resolve('marked')), 'utf8'))
  return assets
}
