import type { DatabaseSync } from 'node:sqlite'
import { required } from '../loader/index.js'
import type { Post } from './index.js'
import type { BoardOperation } from './store.js'

export interface BoardQuery {
  receiver?: string
  task?: string
  sender?: string
  role?: string
  topic?: string
  kind?: Post['kind']
  query?: string
  before?: string
  after?: string
  limit?: number
}
export type PostPreview = Omit<Post, 'input'> & { preview: string }

// Operations remain the sole copy of the original input. Keep a small, indexed
// projection for paging, restoring member references and reading activity.
const projection = `SELECT seq, json_extract(payload,'$.detail.id') AS id,
  json_extract(payload,'$.member') AS sender, json_extract(payload,'$.role') AS role,
  json_extract(payload,'$.detail.topic') AS topic, json_extract(payload,'$.detail.kind') AS kind,
  json_extract(payload,'$.time') AS createdAt,
  substr(coalesce(json_extract(payload,'$.detail.input.text'),payload -> '$.detail.input'),1,121) AS preview,
  json_remove(payload,'$.detail.input') AS activity
  FROM operations WHERE json_extract(payload,'$.action')='publish'`

export function indexPosts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS posts (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE, sender TEXT, role TEXT, topic TEXT, kind TEXT,
    createdAt TEXT, preview TEXT, activity TEXT);
    CREATE INDEX IF NOT EXISTS by_sender ON posts(sender,seq);
    CREATE INDEX IF NOT EXISTS by_role ON posts(role,seq);
    CREATE INDEX IF NOT EXISTS by_topic ON posts(topic,seq);
    CREATE INDEX IF NOT EXISTS by_kind ON posts(kind,seq);
    CREATE INDEX IF NOT EXISTS goals ON operations(seq) WHERE json_extract(payload,'$.action') IN ('add','complete');
    INSERT INTO posts ${projection} AND seq > (SELECT coalesce(max(seq),0) FROM posts);
    CREATE TRIGGER IF NOT EXISTS index_post AFTER INSERT ON operations
      WHEN json_extract(new.payload,'$.action')='publish' BEGIN
        INSERT INTO posts ${projection} AND seq=new.seq;
      END;`)
}

export function prepareQueries(db: DatabaseSync) {
  // A read-only Inspector can open an older Board before its next activation.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='posts'").get())
    db.exec('CREATE TEMP VIEW posts AS ' + projection)
}

export function operation(payload: unknown): BoardOperation {
  const op: BoardOperation = JSON.parse(String(payload))
  if (op.action === 'publish') {
    const post = op.detail as Post
    if (!post.sender) {
      const { id, createdAt, topic, kind, input } = post
      op.detail = {
        id,
        createdAt,
        sender: op.member,
        role: op.role,
        topic,
        kind,
        ...('input' in post ? { input } : {}),
      }
    }
  }
  return op
}

export function readPost(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT payload FROM posts JOIN operations USING(seq) WHERE id=?').get(id)
  if (!row) throw new Error('Unknown Board message')
  return operation(row.payload).detail as Post
}

type PostRow = PostPreview & { seq: number }
const filters = ['sender', 'role', 'topic', 'kind'] as const
export function selectPosts(db: DatabaseSync, options: BoardQuery) {
  if (
    !options ||
    typeof options !== 'object' ||
    Array.isArray(options) ||
    Object.keys(options).some(
      (key) => ![...filters, 'receiver', 'task', 'before', 'after', 'limit', 'query'].includes(key),
    )
  )
    throw new Error('Invalid Board query')
  const { before, after, query, limit = 20 } = options
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new Error('Expected Board limit from 1 to 50')
  if (before !== undefined && after !== undefined)
    throw new Error('Use only one Board cursor: before or after')
  if (options.kind !== undefined && options.kind !== 'progress' && options.kind !== 'collaboration')
    throw new Error('Unknown Board kind')
  let cursor: number | undefined
  if (before !== undefined || after !== undefined) {
    const id = required(before !== undefined ? before : after, 'Board cursor')
    const row = db.prepare('SELECT seq FROM posts WHERE id=?').get(id)
    if (!row) throw new Error('Unknown Board cursor')
    cursor = Number(row.seq)
  }
  const clauses: string[] = []
  const params: string[] = []
  for (const key of filters) {
    if (options[key] === undefined) continue
    clauses.push(key + '=?')
    params.push(required(options[key], key))
  }
  if (options.task !== undefined) {
    clauses.push("json_extract(payload,'$.detail.input.task')=?")
    params.push(required(options.task, 'task'))
  }
  if (options.receiver !== undefined) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(payload,'$.detail.input.receivers') WHERE value=?)")
    params.push(required(options.receiver, 'receiver'))
  }
  const needle = query === undefined ? undefined : required(query, 'query').toLowerCase()
  const from =
    ' FROM posts' +
    (needle || options.task || options.receiver ? ' JOIN operations USING(seq)' : '') +
    ' WHERE ' +
    (clauses.join(' AND ') || '1')
  const forward = after !== undefined

  // SQLite lower() is ASCII-only. Stream one JSON value at a time for Unicode
  // search because a JS SQLite callback retains its inputs until step() returns.
  function* matches(ascending: boolean, anchor?: number) {
    const detail = needle ? ",payload -> '$.detail' AS body" : ''
    const where = anchor === undefined ? '' : ascending ? ' AND seq>?' : ' AND seq<?'
    const order = ascending ? ' ASC' : ' DESC'
    const cap = needle ? '' : ' LIMIT ' + (limit + 1)
    const statement = db.prepare(`SELECT seq,id,sender,role,kind,topic,createdAt,preview${detail}
      ${from}${where} ORDER BY seq${order}${cap}`)
    for (const { body, ...row } of statement.iterate(
      ...params,
      ...(anchor === undefined ? [] : [anchor]),
    )) {
      if (!needle || String(body).toLowerCase().includes(needle)) yield row as PostRow
    }
  }

  const rows: PostRow[] = []
  for (const row of matches(forward, cursor)) {
    rows.push(row)
    if (rows.length > limit) break
  }

  function hasOpposite() {
    if (cursor === undefined) return false
    for (const _ of matches(!forward, rows[0]!.seq)) return true
    return false
  }

  function countMatches() {
    if (!needle) return Number(db.prepare('SELECT count(*) AS n' + from).get(...params)!.n)
    if (cursor === undefined && rows.length <= limit) return rows.length
    let n = 0
    for (const _ of matches(true)) n++
    return n
  }

  // Consume from the cursor outwards. A byte-limited page must resume at
  // the last returned post, never at the end of the larger SQL window.
  function cursors(size: number) {
    if (!size) return {}
    const more = rows.length > size
    const opposite = hasOpposite()
    const first = rows[0]!.id
    const last = rows[size - 1]!.id
    return {
      before: (forward ? opposite : more) ? (forward ? first : last) : undefined,
      after: (forward ? more : opposite) ? (forward ? last : first) : undefined,
    }
  }

  function previews() {
    const messages: PostPreview[] = []
    let remaining = 8192 - 2
    for (const { seq, preview, ...meta } of rows) {
      if (messages.length === limit) break
      const chars = Array.from(preview)
      const post = {
        ...meta,
        preview: chars.length > 120 ? chars.slice(0, 120).join('') + '…' : chars.join(''),
      }
      remaining -= Buffer.byteLength(JSON.stringify(post)) + (messages.length ? 1 : 0)
      if (remaining < 0) {
        if (!messages.length) throw new Error('Board message metadata exceeds page budget')
        break
      }
      messages.push(post)
    }
    if (!forward) messages.reverse()
    return { messages, ...cursors(messages.length) }
  }

  function full() {
    const seq = rows.slice(0, limit).map((row) => row.seq)
    const messages = seq.length
      ? db
          .prepare(
            'SELECT payload FROM operations WHERE seq IN (' +
              seq.map(() => '?').join(',') +
              ') ORDER BY seq',
          )
          .all(...seq)
          .map((row) => operation(row.payload).detail as Post)
      : []
    return {
      messages,
      ...cursors(messages.length),
      matched: countMatches(),
    }
  }
  return { previews, full }
}
