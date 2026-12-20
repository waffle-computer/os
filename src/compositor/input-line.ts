import type { WorkerInMessage } from './worker-protocol'

type Post = (message: WorkerInMessage) => void

/** A message in line. `null` stands for one that is still being made. */
interface Waiting {
  send: (() => void) | null
}

/**
 * Passes on what the user does in the order it happened, also when the page has yet to make one of
 * the messages. Those behind it wait, and nothing waits otherwise.
 */
export class InputLine {
  readonly #post: Post
  readonly #line: Waiting[] = []

  constructor(post: Post) {
    this.#post = post
  }

  get pending(): boolean {
    return this.#line.length > 0
  }

  post(message: WorkerInMessage): void {
    const send = () => this.#post(message)
    if (this.#line.length === 0) send()
    else this.#line.push({ send })
  }

  /** Takes a place in line for a message. With `null`, there is none after all. */
  postWhenMade(making: Promise<WorkerInMessage | null>): void {
    const waiting: Waiting = { send: null }
    this.#line.push(waiting)
    const finish = (message: WorkerInMessage | null) => {
      waiting.send = () => message && this.#post(message)
      this.#advance()
    }
    making.then(finish, () => finish(null))
  }

  #advance(): void {
    while (this.#line[0]?.send) this.#line.shift()!.send!()
  }
}
