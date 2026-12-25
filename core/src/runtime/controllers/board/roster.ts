import type { BoardController, ReadonlyBoard } from './types.js'

export function membersTopic(role: string) {
  return `system.roles.${role}.members.changed`
}

/** @spec Each routing action contributes one delta per changed role. Status changes and restored members have no delta.
 * @case id=fanout,desc=two peers join in one post,expect=one notice with both addresses
 * @link docs/board.md#rostercontroller
 */
export class RosterController implements BoardController {
  reconcile(board: ReadonlyBoard) {
    return board.rosterChanges.map(({ role, added, removed, members }) => ({
      topic: membersTopic(role),
      receivers: [],
      content: [
        `Role ${role}: ${members.length - added.length + removed.length} -> ${members.length}`,
        'Added: ' + (added.join(', ') || 'none'),
        'Removed: ' + (removed.join(', ') || 'none'),
        'Members: ' + (members.join(', ') || 'none'),
      ].join('\n'),
    }))
  }
}
