import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// @spec Resolve only catalog IDs. Codex appends renames, so the last nonblank name wins.
// @case id=rename,desc=index changes without Teamwork activity,expect=next refresh shows the new name
// @link docs/observation.md#main-sessions
export function codexSessionNames() {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const file = join(home, 'session_index.jsonl')
  let cache: { stamp: string; names: Map<string, string> } | undefined
  let warned: string | undefined
  return async (ids: Set<string>) => {
    try {
      const info = await stat(file, { bigint: true })
      if (!info.isFile()) return
      const stamp = [
        info.ino,
        info.size,
        info.mtimeNs,
        info.ctimeNs,
        JSON.stringify([...ids].sort()),
      ].join(':')
      if (cache?.stamp === stamp) return cache.names

      const names = new Map<string, string>()
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line) continue
        let entry
        try {
          entry = JSON.parse(line)
        } catch {
          // A concurrent append can leave the final line incomplete.
          continue
        }
        if (!ids.has(entry?.id) || typeof entry.thread_name !== 'string') continue
        const name = entry.thread_name.trim()
        if (name) names.set(entry.id, name)
      }
      cache = { stamp, names }
      warned = undefined
      return names
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      if (code !== 'ENOENT' && warned !== code) {
        console.warn('Unable to read Codex session names, showing IDs only (%s)', code)
      }
      warned = code
    }
  }
}
