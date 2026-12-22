#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { boardPosts, markdown } from './board.js'
import { inspect } from './inspect.js'
import { discover, loadPlaybook, readEvents, sessions, summarize } from '@compforge/teamwork'

const usage = `Usage: teamwork <command>

  list                  List project and user Playbooks
  validate <directory>  Check a Playbook and its roles
  sessions              List recorded Codex sessions
  board <session> [--activation <id>] [--member <id>]
                  [--kind progress|collaboration] [--format markdown|json]
                        Export Board messages with their origins (default markdown)
  stats <session>       Print per-activation statistics as JSON
  tail <session>        Follow recorded events as JSON lines
  view [session]        Open the local, read-only Inspector in your browser
  inspect [session]     Serve the same Inspector without opening a browser`

/**
 * @spec Browser launch is optional. Keep the live Inspector available at the printed URL on failure.
 * @link docs/observation.md
 */
function openBrowser(url: string) {
  const command =
    process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  execFile(command, args, (error) => {
    if (error) console.error(`Could not open the browser with ${command}. Open the URL above manually.`)
  })
}

async function main(args: string[]) {
  const [command, path] = args
  if (!command || command === '--help' || command === '-h') {
    console.log(usage)
  } else if (command === 'list' && args.length === 1) {
    const { entries, errors } = await discover(process.cwd())
    for (const entry of entries) console.log(`${entry.source}\t${entry.name}\t${entry.directory}`)
    for (const error of errors) console.error(error)
    if (errors.length) process.exitCode = 1
  } else if ((command === 'view' || command === 'inspect') && args.length <= 2) {
    if (path === '--help' || path === '-h') return console.log(usage)
    const url = await inspect(path)
    console.log(`Teamwork Inspector  ${url}\nPress Ctrl+C to stop.`)
    if (command === 'view') openBrowser(url)
  } else if (command === 'sessions' && args.length === 1) {
    for (const row of await sessions('codex')) console.log(row.updated + '\t' + row.session)
  } else if (command === 'board' && path) {
    const { values } = parseArgs({
      args: args.slice(2),
      options: {
        activation: { type: 'string' },
        member: { type: 'string' },
        kind: { type: 'string' },
        format: { type: 'string', default: 'markdown' },
      },
    })
    if (values.format !== 'markdown' && values.format !== 'json')
      throw new Error('Expected markdown or json')
    if (values.kind !== undefined && values.kind !== 'progress' && values.kind !== 'collaboration')
      throw new Error('Expected progress or collaboration')
    const { events, skipped } = await readEvents('codex', path)
    if (skipped) console.error('Skipped invalid events:', skipped)
    const runs = summarize(events).filter(
      (r) => values.activation === undefined || r.activationId === values.activation,
    )
    if (!runs.length && values.activation !== undefined) throw new Error('Unknown activation')
    const posts = boardPosts(path, events, runs).filter(
      (post) =>
        (values.member === undefined || post.role === values.member) &&
        (values.kind === undefined || post.kind === values.kind),
    )
    console.log(values.format === 'json' ? JSON.stringify(posts, null, 2) : markdown(posts))
  } else if (command === 'stats' && path && args.length === 2) {
    const { events, skipped } = await readEvents('codex', path)
    console.log(JSON.stringify({ skipped, runs: summarize(events) }, null, 2))
  } else if (command === 'tail' && path && args.length === 2) {
    let offset = 0
    while (true) {
      const data = await readEvents('codex', path, offset)
      if (data.skipped) console.error('Skipped invalid events:', data.skipped)
      for (const event of data.events) console.log(JSON.stringify(event))
      offset = data.offset
      await delay(1000)
    }
  } else if (command === 'validate' && path && args.length === 2) {
    const directory = resolve(path)
    const playbook = await loadPlaybook({
      directory,
      name: basename(directory),
      source: 'project',
      description: '',
    })
    for (const warning of playbook.warnings) console.error(warning)
    const count = playbook.roles.size
    const cap = playbook.config.maxMembers
    const members = cap === undefined ? '' : `, maxMembers=${cap}`
    const goals = playbook.config.maxGoals === undefined ? '' : `, maxGoals=${playbook.config.maxGoals}`
    console.log(
      `Valid Playbook ${playbook.name} (${count} ${count === 1 ? 'role' : 'roles'}${members}${goals})`,
    )
  } else {
    console.error(usage)
    process.exitCode = 2
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
