/** One of a few named choices, kept in `localStorage` for later loads. */
export class StoredChoice<T extends string> {
  readonly #key: string
  readonly #choices: readonly string[]
  readonly #fallback: T
  readonly #storage: () => Storage

  constructor(key: string, choices: readonly T[], fallback: T, storage: () => Storage) {
    this.#key = key
    this.#choices = choices
    this.#fallback = fallback
    this.#storage = storage
  }

  parse(value: string | null): T | null {
    return value !== null && this.#choices.includes(value) ? (value as T) : null
  }

  /** `localStorage` may throw (blocked storage, sandboxed frames) or be missing. */
  read(): T {
    try {
      return this.parse(this.#storage().getItem(this.#key)) ?? this.#fallback
    } catch {
      return this.#fallback
    }
  }

  remember(choice: T): boolean {
    try {
      this.#storage().setItem(this.#key, choice)
      return true
    } catch {
      // The choice still applies to this load.
      return false
    }
  }
}
