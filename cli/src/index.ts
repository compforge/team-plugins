#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { historyMarkdown, messagesMarkdown, roleOf } from './board.js'
import { inspect } from './inspect.js'
import {
  discover,
  isMessageKind,
  messageKinds,
  listBoards,
  loadPlaybook,
  readBoard,
  resolveAddress,
  readEvents,
  sessions,
  summarize,
} from '@compforge/teamwork'

const usage = `Usage: teamwork <command>

  list                  List effective Playbooks and their layers in priority order
  validate --name NAME  Check the effective Playbook from the current directory
  validate <directory>  Check one standalone Playbook directory
  sessions              List recorded Codex sessions
  board [session] [--playbook <name>] [--harness codex|dsh] [--format markdown|json]
                        List Boards, or show Current for one session and Playbook
    [--kind message|progress|question|answer] [--sender <id>] [--role <name>] [--search <text>]
                        Filter Current messages by kind, sender, role or content
                        Qualified addresses (playbook/role[/name]) also select the Board
    --history [--zone members|goals|messages] [--action <name>]
              [--member <id>] [--search <text>]
                        Show Board operations in order
  stats <session>       Print per-activation statistics as JSON
  tail <session>        Follow recorded events as JSON lines
  view [session] [--harness codex|dsh]
                        Open the local, read-only Inspector in your browser
  inspect [session] [--harness codex|dsh]
                        Serve the same Inspector without opening a browser`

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

function harnessName(value = 'codex') {
  if (value !== 'codex' && value !== 'dsh') throw new Error('Expected codex or dsh')
  return value
}

function board(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      harness: { type: 'string' },
      playbook: { type: 'string' },
      history: { type: 'boolean' },
      zone: { type: 'string' },
      action: { type: 'string' },
      search: { type: 'string' },
      member: { type: 'string' },
      sender: { type: 'string' },
      role: { type: 'string' },
      kind: { type: 'string' },
      format: { type: 'string', default: 'markdown' },
    },
  })
  const [session] = positionals
  if (positionals.length > 1) throw new Error('Use --playbook <name> to select a Board')
  const harness = harnessName(values.harness)
  if (values.format !== 'markdown' && values.format !== 'json')
    throw new Error('Expected markdown or json')
  if (values.kind !== undefined && !isMessageKind(values.kind))
    throw new Error('Expected one of ' + messageKinds.join(', '))
  if (values.zone !== undefined && !['members', 'goals', 'messages'].includes(values.zone))
    throw new Error('Expected members, goals or messages')
  if (values.history && (values.kind || values.sender || values.role))
    throw new Error('--kind, --sender and --role filter Current messages only')
  if (!values.history && (values.zone || values.action || values.member))
    throw new Error('--zone, --action and --member require --history')
  const json = values.format === 'json'
  if (!session) {
    if (values.history || values.sender || values.role || values.search || values.kind)
      throw new Error('Specify a session to read a Board')
    const boards = listBoards(harness).filter((b) => !values.playbook || b.playbook === values.playbook)
    if (json) console.log(JSON.stringify(boards, null, 2))
    else for (const b of boards) console.log([b.updated, b.session, b.playbook].join('\t'))
    return
  }
  let playbook = values.playbook
  for (const key of ['member', 'sender', 'role'] as const) {
    const value = values[key]
    if (!value?.includes('/')) continue
    const target = resolveAddress(value, playbook)
    playbook = target.playbook
    values[key] = key === 'role' ? target.role : target.local
  }
  if (!playbook) {
    const boards = listBoards(harness).filter((b) => b.session === session)
    if (!boards.length) throw new Error('No Board found for ' + harness + ' session ' + session)
    if (boards.length > 1)
      throw new Error('Select --playbook from ' + boards.map((b) => b.playbook).join(', '))
    playbook = boards[0]!.playbook
  }
  const snapshot = readBoard(harness, session, playbook)
  const { history, ...current } = snapshot
  const query = values.search?.toLowerCase()
  const matches = (item: unknown) => !query || JSON.stringify(item).toLowerCase().includes(query)
  if (values.history) {
    const operations = history.filter(
      (op) =>
        (!values.member || values.member === op.member || values.member === op.identity) &&
        (!values.zone || values.zone === op.zone) &&
        (!values.action || values.action === op.action) &&
        matches(op),
    )
    console.log(json ? JSON.stringify(operations, null, 2) : historyMarkdown(snapshot, operations))
  } else {
    current.messages = current.messages.filter(
      (post) =>
        (!values.sender || values.sender === post.sender) &&
        (!values.role || values.role === roleOf(post.sender)) &&
        (!values.kind || values.kind === post.kind) &&
        matches(post),
    )
    console.log(
      json ? JSON.stringify(current, null, 2) : messagesMarkdown(snapshot, current.messages, true),
    )
  }
}

async function validationEntry(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' } },
  })
  if (values.name && !positionals.length) {
    const { entries, errors } = await discover(process.cwd())
    const entry = entries.find((entry) => entry.name === values.name)
    if (entry) return entry
    for (const error of errors) console.error(error)
    throw new Error('Playbook unavailable: ' + values.name)
  }
  if (values.name === undefined && positionals.length === 1) {
    const directory = resolve(positionals[0]!)
    return { directory, name: basename(directory), source: 'project' as const, description: '' }
  }
  throw new Error('Specify a directory or --name <name>')
}

async function main(args: string[]) {
  const [command, path] = args
  if (!command || command === '--help' || command === '-h' || path === '--help' || path === '-h') {
    console.log(usage)
  } else if (command === 'list' && args.length === 1) {
    const { entries, errors } = await discover(process.cwd())
    for (const entry of entries) {
      const roots = (entry.layers ?? [entry]).map(({ directory }) => directory)
      console.log([entry.source, entry.name, ...roots].join('\t'))
    }
    for (const error of errors) console.error(error)
    if (errors.length) process.exitCode = 1
  } else if (command === 'view' || command === 'inspect') {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: { harness: { type: 'string' } },
    })
    if (positionals.length > 1) throw new Error('Expected at most one session')
    const url = await inspect(harnessName(values.harness), positionals[0])
    console.log(`Teamwork Inspector  ${url}\nPress Ctrl+C to stop.`)
    if (command === 'view') openBrowser(url)
  } else if (command === 'sessions' && args.length === 1) {
    for (const row of await sessions('codex')) console.log(row.updated + '\t' + row.session)
  } else if (command === 'board') {
    board(args.slice(1))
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
  } else if (command === 'validate' && path) {
    const playbook = await loadPlaybook(await validationEntry(args.slice(1)))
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
