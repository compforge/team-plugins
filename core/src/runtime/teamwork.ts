import { BoardBinding, type Host } from './index.js'
import type { ClientRegistry } from './client.js'
import { MemberManager } from './manager.js'
import type { Playbook } from '../loader/index.js'
import { listBoards, readBoardState, type BoardScope } from '../board/store.js'
import type { MessageInput } from '../board/message.js'

/** A directory read never acquires the SQLite writer or starts a client. */
export class BoardManager {
  private readonly live = new Map<string, BoardBinding>()
  constructor(private readonly scope?: BoardScope) {}
  get(name: string) {
    return this.live.get(name)
  }
  values() {
    return this.live.values()
  }
  names() {
    const saved = this.scope ? listBoards(this.scope.harness, this.scope.session) : []
    return [...new Set([...this.live.keys(), ...saved.map((b) => b.playbook)])]
  }
  snapshot(name: string) {
    if (this.scope && this.names().includes(name)) return readBoardState(this.scope, name)
  }
  add(binding: BoardBinding) {
    this.live.set(binding.playbook.name, binding)
  }
}

/** Session-wide indexes share no live bindings with another Main Session.
 * @case id=namespaces,desc=two teams share role and topic names,expect=independent clients and queues
 */
export class Teamwork {
  readonly boards: BoardManager
  readonly members = new MemberManager()
  private closing?: Promise<void>
  constructor(
    readonly clients: ClientRegistry,
    readonly scope?: BoardScope,
  ) {
    this.boards = new BoardManager(scope)
  }
  get closed() {
    return !!this.closing
  }
  open(playbook: Playbook, host: Omit<Host, 'clients'>, goal?: string) {
    if (this.closed) throw new Error('Teamwork session closed')
    const existing = this.boards.get(playbook.name)
    if (existing) return existing
    const binding = new BoardBinding(
      playbook,
      goal,
      { ...host, clients: this.clients },
      this.scope,
      this.members,
    )
    this.boards.add(binding)
    return binding
  }
  close(reason = 'shutdown') {
    this.closing ??= Promise.all(Array.from(this.boards.values(), (b) => b.close(reason))).then(() => {})
    return this.closing
  }
}

// Keep Board-local addresses on the wire to members. Resolve the whole envelope
// before opening a writer, so mixed destinations cannot partially publish.
export function resolvePost(input: MessageInput, playbook?: string) {
  const receivers = input.receivers?.map((address) => {
    if (!address.includes('/')) return address
    const [name, role, member, ...extra] = address.split('/')
    if (!name || !role || extra.length || member === '' || role.includes('@') || member?.includes('@'))
      throw new Error('Expected playbook/role or playbook/role/member')
    if (playbook && playbook !== name) throw new Error('All receivers must belong to one Board')
    playbook = name
    if (role === 'leader' && (!member || member === 'main')) return 'main'
    return member ? role + '@' + member : role
  })
  return { playbook, input: { ...input, receivers } }
}
