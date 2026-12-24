import { BoardBinding, type Host } from './index.js'
import type { ClientRegistry, MainClient } from './client.js'
import { MemberManager } from './manager.js'
import type { Playbook } from '../loader/index.js'
import { BoardManager } from './board-manager.js'
import type { BoardScope } from '../board/store.js'
import type { MessageInput } from '../board/message.js'

/** Session-wide indexes share no live bindings with another Main Session.
 * @case id=namespaces,desc=two teams share role and topic names,expect=independent clients and queues
 */
export class Teamwork {
  readonly boards: BoardManager
  readonly members = new MemberManager()
  private closing?: Promise<void>
  constructor(
    readonly clients: ClientRegistry,
    readonly main: MainClient,
    readonly scope?: BoardScope,
  ) {
    this.boards = new BoardManager(scope)
  }
  get closed() {
    return !!this.closing
  }
  open(playbook: Playbook, host: Omit<Host, 'clients' | 'main'>, goal?: string) {
    if (this.closed) throw new Error('Teamwork session closed')
    const existing = this.boards.get(playbook.name)
    if (existing) return existing
    return new BoardBinding(
      playbook,
      goal,
      { ...host, clients: this.clients, main: this.main },
      this.scope,
      this.members,
      this.boards,
    )
  }
  wait(signal: AbortSignal, seconds: number) {
    if (this.closed) throw new Error('Main session closed')
    return this.main.wait({
      signal,
      seconds,
      busy: () => Array.from(this.boards.values()).some((board) => board.busy),
    })
  }
  close(reason = 'shutdown') {
    this.closing ??= Promise.all([
      this.main.close(),
      ...Array.from(this.boards.values(), (b) => b.close(reason)),
    ]).then(() => {})
    return this.closing
  }
}

export function resolveAddress(address: string, playbook?: string) {
  if (!address.includes('/')) return { playbook, local: address }
  const [name, role, member, ...extra] = address.split('/')
  if (!name || !role || extra.length || member === '' || role.includes('@') || member?.includes('@'))
    throw new Error('Expected playbook/role or playbook/role/member')
  if (playbook && playbook !== name) throw new Error('All addresses must belong to one Board')
  const local =
    role === 'leader' && (!member || member === 'main')
      ? 'main'
      : member && member !== role
        ? role + '@' + member
        : role
  return { playbook: name, local, role, member }
}

// Keep Board-local addresses on the wire. A qualified default member must
// bypass task routing, which only applies when the caller addressed a role.
export function resolvePost(input: MessageInput, playbook?: string) {
  const receivers = input.receivers?.map((address) => {
    const target = resolveAddress(address, playbook)
    playbook = target.playbook
    if (target.member && target.member === target.role) return target.role + '@' + target.member
    return target.local
  })
  return { playbook, input: { ...input, receivers } }
}
