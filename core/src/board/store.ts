import { initialStatus } from '../runtime/member.js'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Message } from './message.js'
import type { BoardMember, Goal } from './index.js'
import { indexPosts, operation, readPost, selectPosts, type BoardQuery } from './messages.js'

export interface BoardScope {
  harness: string
  session: string
}
interface MemberSession {
  id: string
  backend: string
  harness: string
  harnessType?: string
  fingerprint?: string
  models?: string[]
  cwd?: string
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
export interface BoardState extends BoardInfo {
  members: BoardMember[]
  goals: Goal[]
}
export interface BoardSnapshot extends BoardState {
  messages: Message[]
  history: BoardOperation[]
}
export interface BoardPage extends BoardState {
  messages: Message[]
  before?: string
  after?: string
  total: number
  matched: number
  senders: string[]
  roles: string[]
  topics: string[]
}

const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,159}$/
function directory(...ids: string[]) {
  if (ids.some((id) => !segment.test(id))) throw new Error('Invalid Board path')
  return join(homedir(), '.teamwork', 'sessions', ...ids)
}

function open(scope: BoardScope | undefined, playbook: string, readOnly: boolean) {
  // Discovery and validation never open a database.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  if (!scope) return new DatabaseSync(':memory:')
  const dir = directory(scope.harness, scope.session, playbook)
  const file = join(dir, 'board.sqlite')
  if (!readOnly) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'a', 0o600))
  }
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

function state(db: DatabaseSync, scope: BoardScope, playbook: string) {
  const meta = info(db)
  if (!meta) throw new Error('No saved Board')
  // Session references share the roster commit but never enter public Board views.
  const stored: (BoardMember & { sessionRef?: MemberSession })[] = JSON.parse(meta.members)
  const sessions = new Map<string, MemberSession>()
  const live = active(meta.owner)
  const members = stored
    .filter((m) => live || m.joinedAt)
    .map(({ sessionRef, ...member }) => {
      if (sessionRef) sessions.set(member.identity, sessionRef)
      return member
    })
  if (!live)
    for (const member of members) {
      member.phase = 'idle'
      member.pending = 0
      delete member.busySince
      delete member.activity
      member.conditions = initialStatus(meta.updated).conditions
      if (member.id === 'main') member.role = 'leader'
    }
  const goals: Goal[] = []
  let lastGoalTime = -1
  for (const row of db
    .prepare(
      "SELECT payload FROM operations WHERE json_extract(payload,'$.zone')='goals' AND json_extract(payload,'$.action') IN ('add','update','complete') ORDER BY seq",
    )
    .iterate()) {
    const op = operation(row.payload)
    lastGoalTime = Math.max(lastGoalTime, Date.parse(op.time))
    const saved = op.detail as Goal
    if (!saved.id) throw new Error('Invalid Board goal history: missing goal ID')
    if (op.action === 'add') {
      goals.push(saved)
    } else {
      const i = goals.findIndex((g) => g.id === saved.id)
      if (i < 0) throw new Error('Invalid Board goal history')
      if (op.action === 'update') goals[i] = saved
      else goals.splice(i, 1)
    }
  }
  const board = {
    ...scope,
    playbook,
    activationId: meta.activationId,
    updated: meta.updated,
    members,
    goals,
  }
  return { board, lastGoalTime, sessions }
}

function inspect<T>(
  harness: string,
  session: string,
  playbook: string,
  read: (db: DatabaseSync, board: BoardState) => T,
) {
  const scope = { harness, session }
  const db = open(scope, playbook, true)
  try {
    db.exec('BEGIN')
    return read(db, state(db, scope, playbook).board)
  } finally {
    db.close()
  }
}

export function readStoredMessages(scope: BoardScope, name: string, query: BoardQuery, ids?: string[]) {
  return inspect(scope.harness, scope.session, name, (db) =>
    ids ? { messages: ids.map((id) => readPost(db, id)) } : selectPosts(db, query).previews(),
  )
}

export function readBoardState(scope: BoardScope, name: string) {
  if (!existsSync(join(directory(scope.harness, scope.session, name), 'board.sqlite'))) return
  return inspect(scope.harness, scope.session, name, (_, board) => board)
}

export function readBoard(harness: string, session: string, playbook: string): BoardSnapshot {
  return inspect(harness, session, playbook, (db, board) => {
    const history = db
      .prepare('SELECT payload FROM operations ORDER BY seq')
      .all()
      .map((row) => operation(row.payload))
    const messages = history.filter((op) => op.action === 'publish').map((op) => op.detail as Message)
    return { ...board, history, messages }
  })
}

export function readBoardActivity(harness: string, session: string, playbook: string) {
  return inspect(harness, session, playbook, (db, board) => {
    // The activity view omits report text and locations, including the roster copy.
    for (const member of board.members) {
      if (!member.progress) continue
      const { messageId, reportedAt } = member.progress
      member.progress = { messageId, reportedAt }
    }
    const history = db
      .prepare(
        `SELECT coalesce(CASE WHEN posts.kind='progress' THEN json_remove(posts.activity,'$.detail.where')
           ELSE posts.activity END, operations.payload) AS payload
         FROM operations LEFT JOIN posts USING(seq) ORDER BY operations.seq`,
      )
      .all()
      .map((row) => operation(row.payload))
    return { ...board, history }
  })
}

function totalPosts(db: DatabaseSync) {
  return Number(db.prepare('SELECT count(*) AS n FROM posts').get()!.n)
}
export function readBoardCounts(harness: string, session: string, playbook: string) {
  return inspect(harness, session, playbook, (db, board) => ({
    members: board.members.length,
    goals: board.goals.length,
    messages: totalPosts(db),
  }))
}
export function readBoardPage(
  harness: string,
  session: string,
  playbook: string,
  options: BoardQuery = {},
): BoardPage {
  return inspect(harness, session, playbook, (db, board) => {
    const choices = (key: 'sender' | 'role' | 'topic') =>
      db
        .prepare(
          'SELECT DISTINCT ' + key + ' AS value FROM posts WHERE value IS NOT NULL ORDER BY value',
        )
        .all()
        .map((row) => String(row.value))
    return {
      ...board,
      ...selectPosts(db, options).full(),
      total: totalPosts(db),
      senders: choices('sender'),
      roles: choices('role'),
      topics: choices('topic'),
    }
  })
}

function dirs(path: string) {
  if (!existsSync(path)) return []
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && segment.test(entry.name))
    .map((entry) => entry.name)
}

export function listBoards(harness: string, mainSession?: string): BoardInfo[] {
  const boards: BoardInfo[] = []
  for (const session of mainSession === undefined ? dirs(directory(harness)) : [mainSession]) {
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
 * @case id=dead-host,desc=writer terminated without exit,expect=next activation restores the roster and session references without live grants
 * @link docs/board.md#持久化与恢复
 */
export class BoardStore {
  private db: DatabaseSync
  sessions = new Map<string, MemberSession>()
  constructor(
    private scope: BoardScope | undefined,
    private playbook: string,
    activationId: string,
  ) {
    this.db = open(scope, playbook, false)
    try {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS board (id INTEGER PRIMARY KEY, activation TEXT, updated TEXT, owner INTEGER, members TEXT);
        CREATE TABLE IF NOT EXISTS operations (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL);`)
      indexPosts(this.db)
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

  // A saved child must not switch to a different team after the host restarts.
  belongsToAnotherBoard(backend: string, session: string) {
    const scope = this.scope
    if (!scope) return false
    for (const name of dirs(directory(scope.harness, scope.session))) {
      if (
        name === this.playbook ||
        !existsSync(join(directory(scope.harness, scope.session, name), 'board.sqlite'))
      )
        continue
      const db = open(scope, name, true)
      try {
        const found = db
          .prepare(
            `SELECT 1 FROM board, json_each(board.members)
          WHERE json_extract(value,'$.sessionRef.backend')=?
          AND json_extract(value,'$.sessionRef.id')=? LIMIT 1`,
          )
          .get(backend, session)
        if (found) return true
      } finally {
        db.close()
      }
    }
    return false
  }

  restore() {
    if (!this.scope) return
    const { board, lastGoalTime, sessions } = state(this.db, this.scope, this.playbook)
    this.sessions = sessions
    const latest = this.db
      .prepare(
        "SELECT sender,id FROM posts WHERE seq IN (SELECT max(seq) FROM posts WHERE kind!='progress' GROUP BY sender)",
      )
      .all() as Pick<Message, 'sender' | 'id'>[]
    return { ...board, lastGoalTime, latest: latest.filter((p) => !this.removedSince(p.sender, p.id)) }
  }

  // History is immutable. A reused local address starts with no inherited task ownership.
  removedSince(member: string, post: string) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM operations
      WHERE json_extract(payload,'$.action')='remove' AND json_extract(payload,'$.member')=?
      AND seq > (SELECT seq FROM posts WHERE id=?) LIMIT 1`,
      )
      .get(member, post)
  }

  // Use the latest explicit assignment from Main on this Board. The address is
  // checked against the active roster, including after a role limit changes.
  assigned(role: string, task: string) {
    const row = this.db
      .prepare(
        `SELECT id, json_extract(payload,'$.detail.receivers') AS ids
         FROM posts JOIN operations USING(seq)
         WHERE sender='main' AND kind='message'
           AND json_extract(payload,'$.detail.task')=?
           AND json_type(payload,'$.detail.receivers')='array'
           AND EXISTS (SELECT 1 FROM json_each(payload,'$.detail.receivers')
                       WHERE value=? OR instr(value,? || '@')=1)
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(task, role, role)
    if (!row) return
    const ids = (JSON.parse(String(row.ids)) as unknown[]).filter(
      (id): id is string => typeof id === 'string' && (id === role || id.startsWith(role + '@')),
    )
    if (ids.length === 1 && !this.removedSince(ids[0]!, String(row.id))) return ids[0]
  }

  /** Resolve replies from this Board's original posts, including those before reentry. */
  publisher(role: string, task: string) {
    const authors = this.db
      .prepare(
        `SELECT DISTINCT sender FROM posts JOIN operations USING(seq)
         WHERE role=? AND kind='message' AND sender!='main'
           AND NOT EXISTS (SELECT 1 FROM operations r WHERE json_extract(r.payload,'$.action')='remove'
             AND json_extract(r.payload,'$.member')=posts.sender AND r.seq>posts.seq)
           AND json_extract(payload,'$.detail.task')=?
         LIMIT 2`,
      )
      .all(role, task)
    if (authors.length === 1) return String(authors[0]!.sender)
  }

  read(id: string) {
    return readPost(this.db, id)
  }

  list(options: BoardQuery) {
    return selectPosts(this.db, options).previews()
  }

  save(members: BoardMember[], operation?: BoardOperation) {
    if (!this.scope && operation?.action !== 'publish' && operation?.action !== 'remove') return
    const updated = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (operation)
        this.db.prepare('INSERT INTO operations(payload) VALUES(?)').run(JSON.stringify(operation))
      this.db
        .prepare('UPDATE board SET updated=?,members=? WHERE id=1')
        .run(
          updated,
          JSON.stringify(
            members.map((member) => ({ ...member, sessionRef: this.sessions.get(member.identity) })),
          ),
        )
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
