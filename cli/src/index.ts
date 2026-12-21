#!/usr/bin/env node
import { basename, resolve } from 'node:path'
import { discover, loadTeam } from '@compforge/teamwork'

const usage = `Usage: teamwork <command>

  list                  List project and user Teams
  validate <directory>  Check a Team definition and its members`

async function main(args: string[]) {
  const [command, path] = args
  if (!command || command === '--help' || command === '-h') {
    console.log(usage)
  } else if (command === 'list' && args.length === 1) {
    const { entries, errors } = await discover(process.cwd())
    for (const entry of entries) console.log(`${entry.source}\t${entry.name}\t${entry.directory}`)
    for (const error of errors) console.error(error)
    if (errors.length) process.exitCode = 1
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
