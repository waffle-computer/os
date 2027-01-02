import type { Theme, Wallpaper } from '../themes'
import { ImageTimeout } from './images'

export const upload = { name: 'your image' } as const
type Target = Theme | Wallpaper | typeof upload

interface Failure {
  readonly target: Target
  readonly message: string
}

export interface PickerState {
  readonly pending?: Target
  readonly failure?: Failure
  /** Full images decoded in this attachment. Browser cache residency is unknown. */
  readonly loaded: (wall: Wallpaper) => boolean
}

type Listener = (state: PickerState) => void

function failureMessage(target: Target, reason: unknown) {
  if (reason instanceof ImageTimeout) {
    if (target === upload) return 'Loading your image timed out. Choose another file.'
    return `Loading ${target.name} timed out. Select it to try again.`
  }
  if (reason instanceof DOMException && reason.name === 'EncodingError') {
    if (target === upload) return "Couldn't load your image. Choose another file."
    return `Couldn't load ${target.name}. Select it to try again.`
  }
  if (reason instanceof Error) return reason.message
  return 'Could not apply this image.'
}

/** Transient feedback follows Settings across panel and command menu changes. */
export class Picker {
  readonly #loaded = new WeakSet<Wallpaper>()
  readonly #listeners = new Set<Listener>()
  readonly #hasLoaded = (wall: Wallpaper) => this.#loaded.has(wall)
  #state: PickerState = { loaded: this.#hasLoaded }

  follow(listener: Listener) {
    this.#listeners.add(listener)
    listener(this.#state)
    return () => this.#listeners.delete(listener)
  }

  dispose() {
    this.#listeners.clear()
  }

  decoded(wall: Wallpaper) {
    this.#loaded.add(wall)
    // A pending choice publishes its result after the save. Startup has no such event.
    if (!this.#state.pending) this.#publish(this.#state)
  }

  start(pending: Target) {
    this.#publish({ pending })
  }

  finish() {
    this.#publish({ failure: this.#state.failure })
  }

  // A file rejected before selection has no request to retire.
  rejectUpload(reason: unknown) {
    this.#publish({
      pending: this.#state.pending,
      failure: { target: upload, message: failureMessage(upload, reason) },
    })
  }

  fail(reason: unknown) {
    const target = this.#state.pending
    if (!target) return
    this.#publish({ failure: { target, message: failureMessage(target, reason) } })
  }

  #publish(change: Pick<PickerState, 'pending' | 'failure'>) {
    this.#state = { ...change, loaded: this.#hasLoaded }
    for (const listener of this.#listeners) listener(this.#state)
  }
}
