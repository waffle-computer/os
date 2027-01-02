import type { Caller, CommandContext, Dispatch, Handler, Kind, Outcome } from './contract'
import { refused, Source } from './contract'
import type { Command, Declaration, Parsed } from './declaration'

const RETIRED = 'This command is no longer available.'
const RESTRICTED = 'This command is not allowed here.'

interface Entry {
  readonly command: Command<unknown>
  readonly handler: Handler<never>
  readonly signal: AbortSignal
  readonly available: () => boolean
}

export class Catalogue {
  readonly #entries = new Map<string, Entry>()
  readonly #names = new Set<string>()

  constructor(
    private readonly windowId: CommandContext['windowId'],
    private readonly announce: (caller: Caller, title: string) => void,
  ) {}

  register<Input>(
    command: Command<Input>,
    handler: Handler<NoInfer<Input>>,
    signal: AbortSignal,
    available = () => true,
  ): void {
    signal.throwIfAborted()
    const names = [command.id].concat(command.aliases ?? [])
    for (const name of names) {
      if (!name || this.#names.has(name) || names.indexOf(name) !== names.lastIndexOf(name))
        throw new Error('Duplicate desktop command: ' + name)
    }
    this.#entries.set(command.id, { command, handler, signal, available })
    for (const name of names) this.#names.add(name)
    signal.addEventListener(
      'abort',
      () => {
        this.#entries.delete(command.id)
        for (const name of names) this.#names.delete(name)
      },
      { once: true },
    )
  }

  bind(caller: Caller, allow?: Kind): Dispatch {
    const dispatch = <Input>(command: Command<Input>, input: Input): Outcome => {
      const entry = this.#entries.get(command.id)
      if (!entry || entry.command !== command) return refused(RETIRED)
      if (allow && command.kind !== allow) return refused(RESTRICTED)
      const signal =
        caller.signal === entry.signal
          ? caller.signal
          : AbortSignal.any([caller.signal, entry.signal])
      const current = () => !signal.aborted && caller.current() && entry.available()
      if (!current()) return refused(RETIRED)
      if (caller.source !== Source.User) this.announce(caller, command.title)
      const context: CommandContext = {
        ...caller,
        signal,
        current,
        windowId: this.windowId,
        dispatch: (next, args) => (current() ? dispatch(next, args) : refused(RETIRED)),
      }
      // Registration couples the input and handler. Identity above rules out a reused name.
      const handler = entry.handler as Handler<Input>
      return handler(input, context)
    }
    return dispatch
  }

  declarations(caller: Caller, allow?: Kind): readonly Declaration[] {
    const dispatch = this.bind(caller, allow)
    return Array.from(this.#entries.values(), ({ command, signal }) => ({
      ...command,
      async parse(words: readonly string[], name: string): Promise<Parsed> {
        const result = await command.parse(words, name)
        if (!result.ok) return result
        const run = (): Outcome =>
          signal.aborted ? refused(RETIRED) : dispatch(command, result.input)
        return { ok: true, run }
      },
    }))
  }
}
