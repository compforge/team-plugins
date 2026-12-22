import { closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { BoardMember, Goal, Post } from './index.js'

export interface BoardScope {
  harness: string
  session: string
}
export interface BoardInfo extends BoardScope {
  playbook: string
  activationId: string
  updated: string
}
export interface BoardOperation {
  time: string
  activationId: string
  zone: 'members' | 'goals' | 'messages'
  action: string
  member: string
  identity: string
  role: string
  detail?: unknown
}
export interface BoardSnapshot extends BoardInfo {
  members: BoardMember[]
  goals: Goal[]
  messages: Post[]
  history: BoardOperation[]
}

export function identity(playbook: string, role: string, name: string) {
  return [playbook, role, name].join('/')
}

const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,159}$/
function directory(...ids: string[]) {
  if (ids.some((id) => !segment.test(id))) throw new Error('Invalid Board path')
  return join(homedir(), '.teamwork', 'sessions', ...ids)
}

function open(scope: BoardScope, playbook: string, readOnly: boolean) {
  const dir = directory(scope.harness, scope.session, playbook)
  const file = join(dir, 'board.sqlite')
  if (!readOnly) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'a', 0o600))
  }
  // Load only for persistent Boards. Ordinary discovery and validation never open a database.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly })
  db.exec('PRAGMA busy_timeout = 3000')
  return db
}

function active(owner: number | null) {
  if (!owner) return false
  try {
    process.kill(owner, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function info(db: DatabaseSync) {
  return db
    .prepare('SELECT activation AS activationId, updated, owner, members FROM board WHERE id=1')
    .get() as
    { activationId: string; updated: string; owner: number | null; members: string } | undefined
}

function snapshot(db: DatabaseSync, scope: BoardScope, playbook: string): BoardSnapshot {
  const meta = info(db)
  if (!meta) throw new Error('No saved Board')
  const members: BoardMember[] = JSON.parse(meta.members)
  if (!active(meta.owner))
    for (const member of members) {
      member.state = 'idle'
      if (member.id === 'main') member.role = 'leader'
    }
  const history: BoardOperation[] = []
  const goals: Goal[] = []
  const messages: Post[] = []
  for (const row of db.prepare('SELECT payload FROM operations ORDER BY seq').iterate()) {
    const op: BoardOperation = JSON.parse(String(row.payload))
    history.push(op)
    if (op.action === 'publish') messages.push(op.detail as Post)
    if (op.action === 'add') goals.push(op.detail as Goal)
    if (op.action === 'complete') {
      const i = goals.findIndex((g) => g.createdAt === (op.detail as Goal).createdAt)
      if (i < 0) throw new Error('Invalid Board goal history')
      goals.splice(i, 1)
    }
  }
  return {
    ...scope,
    playbook,
    activationId: meta.activationId,
    updated: meta.updated,
    members,
    history,
    goals,
    messages,
  }
}

export function readBoard(harness: string, session: string, playbook: string) {
  const scope = { harness, session }
  const db = open(scope, playbook, true)
  try {
    db.exec('BEGIN')
    return snapshot(db, scope, playbook)
  } finally {
    db.close()
  }
}

function dirs(path: string) {
  if (!existsSync(path)) return []
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && segment.test(entry.name))
    .map((entry) => entry.name)
}

export function listBoards(harness: string): BoardInfo[] {
  const boards: BoardInfo[] = []
  for (const session of dirs(directory(harness))) {
    const scope = { harness, session }
    for (const playbook of dirs(directory(harness, session))) {
      if (!existsSync(join(directory(harness, session, playbook), 'board.sqlite'))) continue
      const db = open(scope, playbook, true)
      try {
        if (!db.prepare("SELECT name FROM sqlite_master WHERE name='board'").get()) continue
        const meta = info(db)
        if (meta)
          boards.push({ ...scope, playbook, updated: meta.updated, activationId: meta.activationId })
      } finally {
        db.close()
      }
    }
  }
  return boards.sort((a, b) => b.updated.localeCompare(a.updated))
}

/**
 * @spec One writer per harness/session/playbook. Readers see the roster and operation log at a single commit.
 * @case id=dead-host,desc=writer terminated without exit,expect=next activation restores shared state only
 * @link docs/architecture.md#board-contract
 */
export class BoardStore {
  private db: DatabaseSync
  constructor(scope: BoardScope, playbook: string, activationId: string) {
    this.db = open(scope, playbook, false)
    try {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS board (id INTEGER PRIMARY KEY, activation TEXT, updated TEXT, owner INTEGER, members TEXT);
        CREATE TABLE IF NOT EXISTS operations (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL);`)
      const previous = info(this.db)
      if (previous && active(previous.owner))
        throw new Error('Board already active for this session and Playbook')
      this.db
        .prepare(
          "INSERT INTO board VALUES (1,?,?,?,'[]') ON CONFLICT(id) DO UPDATE SET activation=excluded.activation,owner=excluded.owner,updated=excluded.updated",
        )
        .run(activationId, new Date().toISOString(), process.pid)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.close()
      throw e
    }
  }

  restore(scope: BoardScope, playbook: string) {
    return snapshot(this.db, scope, playbook)
  }

  history(after: number) {
    const rows = this.db
      .prepare('SELECT seq,payload FROM operations WHERE seq>? ORDER BY seq LIMIT 31')
      .all(after)
    const next = rows.length > 30 ? Number(rows[29]!.seq) : undefined
    const operations = rows.slice(0, 30).map((row) => JSON.parse(String(row.payload)) as BoardOperation)
    return { operations, next }
  }

  save(members: BoardMember[], operation?: BoardOperation) {
    const updated = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (operation)
        this.db.prepare('INSERT INTO operations(payload) VALUES(?)').run(JSON.stringify(operation))
      this.db
        .prepare('UPDATE board SET updated=?,members=? WHERE id=1')
        .run(updated, JSON.stringify(members))
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  close() {
    try {
      this.db.prepare('UPDATE board SET owner=NULL,updated=? WHERE id=1').run(new Date().toISOString())
    } finally {
      this.db.close()
    }
  }
}
