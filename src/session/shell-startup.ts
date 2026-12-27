/** What the terminal has observed about its shell. */
export const ShellReadiness = {
  /** No prompt observed yet. Typing can still reach a promptless program after the input deadline. */
  Starting: 'starting',
  /** The shell started its line editor or left a plain prompt on screen. */
  Ready: 'ready',
  /** It failed, exited or was closed: input goes nowhere. */
  Ended: 'ended',
} as const
export type ShellReadiness = (typeof ShellReadiness)[keyof typeof ShellReadiness]

/** The two signs of a prompt in the guest's output. */
export const ShellPrompt = {
  LineEditor: 'line-editor',
  Plain: 'plain',
} as const
export type ShellPrompt = (typeof ShellPrompt)[keyof typeof ShellPrompt]

/** What each terminal says about its program, the same for the console and a terminal window. */
export interface ShellSignal {
  readonly readiness: ShellReadiness
  /**
   * Settles once: `Ready`, or `Ended` when the terminal went first. Never rejects. A terminal that
   * goes later shows only in `readiness`.
   */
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
const NEWLINE = '\n'
const ESCAPE = '\x1b'
const BELL = '\x07'
/** Control sequences (`ESC [` up to a final letter), as in a colour reset. */
const CONTROL_SEQUENCE = '\\[[0-?]*[ -/]*[@-~]'
/** Charset choices (`ESC (B`), as in a colour reset. */
const CHARSET_CHOICE = '[ -/]+[0-~]'
/** Commands to the terminal (`ESC ]` up to a bell or `ESC \`), such as prompt marks and titles. */
const TERMINAL_COMMAND = `\\][^${BELL}${ESCAPE}]*(?:${BELL}|${ESCAPE}\\\\)`
/** None of these puts text on the line. */
const SILENT = new RegExp(
  `${ESCAPE}(?:${CONTROL_SEQUENCE}|${CHARSET_CHOICE}|${TERMINAL_COMMAND})`,
  'g',
)
/** Enough to hold a silent sequence that output chunks split. */
const LINE_KEPT = 64

/** The start of what the last line of `text` shows; a sequence still incomplete counts. */
function lastLine(text: string): string {
  const line = text.slice(text.lastIndexOf(NEWLINE) + 1)
  return line.replace(SILENT, '').trimStart().slice(0, LINE_KEPT)
}

/** Runs `done` once it has run for `left` ms, not counting the time it was paused. */
class Countdown {
  private timer?: ReturnType<typeof setTimeout>
  private startedAt = 0

  constructor(
    private left: number,
    private readonly done: () => void,
  ) {}

  run(): void {
    if (this.timer !== undefined) return
    this.startedAt = performance.now()
    this.timer = setTimeout(this.done, this.left)
  }

  pause(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.left -= performance.now() - this.startedAt
  }
}

export interface StartupOptions {
  readonly waits?: StartupWaits
  /** While the storage is parked the program cannot get on, so that time counts for no wait. */
  readonly parked?: () => boolean
}

/**
 * A startup file can read input without printing a prompt. Release typing after `limitMs` so it
 * can finish, but keep watching for a line editor or a standing prompt before reporting Ready.
 */
export class ShellStartup implements ShellSignal {
  private state: ShellReadiness = ShellReadiness.Starting
  private readonly settled = Promise.withResolvers<ShellReadiness>()
  private readonly decoder = new TextDecoder('latin1')
  private readonly waits: StartupWaits
  private limit?: Countdown
  private prompt?: Countdown
  /** The end of the output so far, which may hold the start of the sequence. */
  private tail = ''
  private line = ''

  constructor(
    private readonly options: StartupOptions,
    /** Runs once, without a prompt if the input deadline came first. */
    private readonly onRelease: (prompt?: ShellPrompt) => void,
  ) {
    this.waits = options.waits ?? DEFAULT_WAITS
    this.limit = this.after(this.waits.limitMs, () => this.releaseInput())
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
    const output = this.decoder.decode(bytes)
    const text = this.tail + output
    if (text.includes(LINE_EDITOR_READS)) {
      this.prompted(ShellPrompt.LineEditor)
      return
    }
    this.tail = text.slice(1 - LINE_EDITOR_READS.length)
    this.line = lastLine(this.line + output)
    this.prompt?.pause()
    this.prompt = this.line
      ? this.after(this.waits.promptMs, () => this.prompted(ShellPrompt.Plain))
      : undefined
  }

  /** The storage was parked or came back: the waits stop, or go on with the time they had left. */
  parkedChanged(): void {
    if (this.state !== ShellReadiness.Starting) return
    for (const wait of [this.limit, this.prompt]) {
      if (this.options.parked?.()) wait?.pause()
      else wait?.run()
    }
  }

  /** The terminal is going, whether or not its program was ready. */
  end(): void {
    if (this.state === ShellReadiness.Ended) return
    this.state = ShellReadiness.Ended
    this.limit?.pause()
    this.prompt?.pause()
    this.settled.resolve(this.state)
  }

  private after(ms: number, done: () => void): Countdown {
    const wait = new Countdown(ms, done)
    if (!this.options.parked?.()) wait.run()
    return wait
  }

  private releaseInput(prompt?: ShellPrompt): void {
    if (!this.limit) return
    this.limit.pause()
    this.limit = undefined
    this.onRelease(prompt)
  }

  private prompted(prompt: ShellPrompt): void {
    if (this.state !== ShellReadiness.Starting) return
    this.state = ShellReadiness.Ready
    this.prompt?.pause()
    this.releaseInput(prompt)
    this.settled.resolve(this.state)
  }
}
