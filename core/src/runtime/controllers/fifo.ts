/** @spec A member keeps the head until admission. A Board takes a stable prefix for one reconciliation pass.
 * @link docs/member.md#source-与-queue
 */
export class Fifo<T> {
  private items: T[] = []
  get length() {
    return this.items.length
  }
  get head() {
    return this.items[0]
  }
  push(item: T) {
    this.items.push(item)
  }
  shift() {
    return this.items.shift()
  }
  takeAll() {
    const items = this.items
    this.items = []
    return items
  }
}
