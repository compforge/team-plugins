import type { BoardBinding } from './index.js'
import { listBoards, readBoardState, type BoardScope } from '../board/store.js'
import { builtins } from './controllers/board/index.js'
import type { ControllerRegistration } from './controllers/board/types.js'

/** A directory read never acquires the SQLite writer or starts a client. */
export class BoardManager {
  private readonly live = new Map<string, BoardBinding>()
  private timer?: ReturnType<typeof setInterval>
  private readonly registrations = [...builtins]

  register(controller: ControllerRegistration) {
    if (this.live.size) throw new Error('Register controllers before opening Boards')
    if (this.registrations.some((c) => c.name === controller.name))
      throw new Error('Duplicate Board controller ' + controller.name)
    this.registrations.push(controller)
  }

  controllers() {
    return this.registrations.values()
  }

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
    if (this.scope) return readBoardState(this.scope, name)
  }
  add(binding: BoardBinding) {
    this.live.set(binding.playbook.name, binding)
    if (this.timer) return
    this.timer = setInterval(() => {
      for (const board of this.live.values()) board.tick()
    }, 30_000)
    this.timer.unref?.()
  }
  remove(binding: BoardBinding) {
    if (this.get(binding.playbook.name) !== binding) return
    this.live.delete(binding.playbook.name)
    if (!this.live.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}
