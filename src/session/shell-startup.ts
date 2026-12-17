/** Whether the program in a terminal takes typing yet. */
export const ShellReadiness = {
  /** Still starting: input is held. */
  Starting: 'starting',
  /** At its first prompt, or past the wait for one: input reaches it. */
  Ready: 'ready',
  /** It failed, exited or was closed: input goes nowhere. */
  Ended: 'ended',
} as const
export type ShellReadiness = (typeof ShellReadiness)[keyof typeof ShellReadiness]

/** How the wait for a program ended. */
export const StartupEnd = {
  /** Its line editor is reading: the program is at its prompt. */
  LineEditor: 'line-editor',
  /** A wait ran out, so it may be at a plain prompt or still busy. */
  Waited: 'waited',
  /** The terminal went first. */
  Gone: 'gone',
} as const
export type StartupEnd = (typeof StartupEnd)[keyof typeof StartupEnd]

/** What each terminal says about its program, the same for the console and a terminal window. */
export interface ShellSignal {
  readonly readiness: ShellReadiness
  /** Settles once: `Ready`, or `Ended` when the terminal went first. Never rejects. */
  readonly ready: Promise<ShellReadiness>
}

export interface StartupWaits {
  /** How long a program that never says it takes input can hold typing. */
  readonly limitMs: number
  /** How long an unfinished last line stands before it counts as a prompt. */
  readonly promptMs: number
}

/**
 * `limitMs` has to outlast a shell that loads over a slow network; only a program that prints no
 * prompt ever waits that long. `promptMs` is for shells without a line editor, such as dash.
 */
const DEFAULT_WAITS: StartupWaits = { limitMs: 30_000, promptMs: 1_000 }

/**
 * Bracketed paste on. Readline, like other line editors, writes it once it has put the terminal in
 * raw mode to read a line and before it draws the prompt, so the kernel echoes nothing sent after it.
 */
export const LINE_EDITOR_READS = '\x1b[?2004h'
const NEWLINE = 0x0a

export interface StartupOptions {
  readonly waits?: StartupWaits
  /** While the storage is parked the program cannot get on, so no wait runs out. */
  readonly parked?: () => boolean
}

/**
 * Watches one terminal's output until its program takes input. The program says so itself by
 * starting a line editor. One that has none is ready once its last line stands unfinished, as a
 * prompt does, and any other once `limitMs` passed, so it never holds typing for ever.
 */
export class ShellStartup implements ShellSignal {
  private state: ShellReadiness = ShellReadiness.Starting
  private readonly settled = Promise.withResolvers<ShellReadiness>()
  private readonly decoder = new TextDecoder('latin1')
  private readonly waits: StartupWaits
  private readonly stopLimit: () => void
  private stopPrompt?: () => void
  /** The end of the output so far, which may hold the start of the sequence. */
  private tail = ''

  constructor(
    private readonly options: StartupOptions,
    /** Runs before `ready` settles. */
    private readonly onSettled: (end: StartupEnd) => void,
  ) {
    this.waits = options.waits ?? DEFAULT_WAITS
    this.stopLimit = this.readyAfter(this.waits.limitMs)
  }

  get readiness(): ShellReadiness {
    return this.state
  }

  get ready(): Promise<ShellReadiness> {
    return this.settled.promise
  }

  /** The display took `bytes` of the program's output. */
  observe(bytes: Uint8Array): void {
    if (this.state !== ShellReadiness.Starting || !bytes.length) return
    const text = this.tail + this.decoder.decode(bytes)
    if (text.includes(LINE_EDITOR_READS)) {
      this.settle(StartupEnd.LineEditor)
      return
    }
    this.tail = text.slice(1 - LINE_EDITOR_READS.length)
    this.stopPrompt?.()
    const unfinished = bytes.at(-1) !== NEWLINE
    this.stopPrompt = unfinished ? this.readyAfter(this.waits.promptMs) : undefined
  }

  /** The terminal is going. Does nothing once its program was ready. */
  end(): void {
    this.settle(StartupEnd.Gone)
  }

  private readyAfter(ms: number): () => void {
    let timer: ReturnType<typeof setTimeout>
    const wait = () => {
      timer = setTimeout(() => {
        if (this.options.parked?.()) wait()
        else this.settle(StartupEnd.Waited)
      }, ms)
    }
    wait()
    return () => clearTimeout(timer)
  }

  private settle(end: StartupEnd): void {
    if (this.state !== ShellReadiness.Starting) return
    this.state = end === StartupEnd.Gone ? ShellReadiness.Ended : ShellReadiness.Ready
    this.stopLimit()
    this.stopPrompt?.()
    this.onSettled(end)
    this.settled.resolve(this.state)
  }
}
