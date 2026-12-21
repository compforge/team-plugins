#!/usr/bin/env node
import { basename, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { boardPosts, markdown } from './board.js'
import { inspect } from './inspect.js'
import { discover, loadTeam, readEvents, sessions, summarize } from '@compforge/teamwork'

const usage = `Usage: teamwork <command>

  list                  List project and user Teams
  validate <directory>  Check a Team definition and its members
  sessions              List recorded Codex sessions
  board <session> [--activation <id>] [--format markdown|json]
                        Export Board posts with their origins (default markdown)
  stats <session>       Print per-activation statistics as JSON
  tail <session>        Follow recorded events as JSON lines
  inspect [session]     Serve the local, read-only web inspector`

async function main(args: string[]) {
  const [command, path] = args
  if (!command || command === '--help' || command === '-h') {
    console.log(usage)
  } else if (command === 'list' && args.length === 1) {
    const { entries, errors } = await discover(process.cwd())
    for (const entry of entries) console.log(`${entry.source}\t${entry.name}\t${entry.directory}`)
    for (const error of errors) console.error(error)
    if (errors.length) process.exitCode = 1
  } else if (command === 'inspect' && args.length <= 2) {
    await inspect(path)
  } else if (command === 'sessions' && args.length === 1) {
    for (const row of await sessions('codex')) console.log(row.updated + '\t' + row.session)
  } else if (command === 'board' && path) {
    const { values } = parseArgs({
      args: args.slice(2),
      options: { activation: { type: 'string' }, format: { type: 'string', default: 'markdown' } },
    })
    if (values.format !== 'markdown' && values.format !== 'json')
      throw new Error('Expected markdown or json')
    const { events, skipped } = await readEvents('codex', path)
    if (skipped) console.error('Skipped invalid events:', skipped)
    const runs = summarize(events).filter(
      (r) => values.activation === undefined || r.activationId === values.activation,
    )
    if (!runs.length && values.activation !== undefined) throw new Error('Unknown activation')
    const posts = boardPosts(path, events, runs)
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
    const team = await loadTeam({
      directory,
      name: basename(directory),
      source: 'project',
      description: '',
    })
    for (const warning of team.warnings) console.error(warning)
    console.log(`Valid Team ${team.name} (${team.members.size} members)`)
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
