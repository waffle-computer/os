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

/** How the wait for a program, or the terminal after it, ended. */
export const StartupEnd = {
  /** Its line editor is reading: the program is at its prompt. */
  LineEditor: 'line-editor',
  /** A wait ran out, so it may be at a plain prompt or still busy. */
  Waited: 'waited',
  /** The terminal went. */
  Gone: 'gone',
} as const
export type StartupEnd = (typeof StartupEnd)[keyof typeof StartupEnd]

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
 * How long no shell may be starting before the boot's start is over. The first window opens its
 * shell a moment after the console's prompt, and the first command should have the page to itself.
 */
const QUIET_MS = 2_000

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
 * Watches one terminal's output until its program takes input. The program says so itself by
 * starting a line editor. One that has none is ready once its last line stands unfinished, as a
 * prompt does, and any other once `limitMs` passed, so it never holds typing for ever.
 */
export class ShellStartup implements ShellSignal {
  private state: ShellReadiness = ShellReadiness.Starting
  private readonly settled = Promise.withResolvers<ShellReadiness>()
  private readonly decoder = new TextDecoder('latin1')
  private readonly waits: StartupWaits
  private readonly limit: Countdown
  private prompt?: Countdown
  /** The end of the output so far, which may hold the start of the sequence. */
  private tail = ''
  private line = ''

  constructor(
    private readonly options: StartupOptions,
    /** Runs when the wait ends, before `ready` settles, and when a ready terminal goes. */
    private readonly onSettled: (end: StartupEnd) => void,
  ) {
    this.waits = options.waits ?? DEFAULT_WAITS
    this.limit = this.readyAfter(this.waits.limitMs)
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
      this.settle(StartupEnd.LineEditor)
      return
    }
    this.tail = text.slice(1 - LINE_EDITOR_READS.length)
    this.line = lastLine(this.line + output)
    this.prompt?.pause()
    this.prompt = this.line ? this.readyAfter(this.waits.promptMs) : undefined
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
    this.settle(StartupEnd.Gone)
  }

  private readyAfter(ms: number): Countdown {
    const wait = new Countdown(ms, () => this.settle(StartupEnd.Waited))
    if (!this.options.parked?.()) wait.run()
    return wait
  }

  private settle(end: StartupEnd): void {
    if (this.state === ShellReadiness.Ended) return
    this.state = end === StartupEnd.Gone ? ShellReadiness.Ended : ShellReadiness.Ready
    this.limit.pause()
    this.prompt?.pause()
    this.onSettled(end)
    this.settled.resolve(this.state)
  }
}

/** Follows the shells of one boot, whichever terminal shows them, to say how far its start is. */
export class ShellStarts {
  private starting = 0
  private anyReady = false
  private timer?: ReturnType<typeof setTimeout>
  private readonly first = Promise.withResolvers<void>()
  private readonly quiet = Promise.withResolvers<void>()
  /** The first shell takes input. Stays open while none ever does. */
  readonly firstReady: Promise<void> = this.first.promise
  /**
   * A shell takes input and none has been starting for a while. A shell without a prompt counts as
   * ready after its own limit, so it cannot put this off for ever.
   */
  readonly over: Promise<void> = this.quiet.promise

  add(shell: Pick<ShellSignal, 'ready'>): void {
    this.starting++
    clearTimeout(this.timer)
    void shell.ready.then((readiness) => this.settled(readiness))
  }

  /** The boot ended. */
  stop(): void {
    clearTimeout(this.timer)
  }

  private settled(readiness: ShellReadiness): void {
    this.starting--
    if (readiness === ShellReadiness.Ready) {
      this.anyReady = true
      this.first.resolve()
    }
    if (this.starting || !this.anyReady) return
    this.timer = setTimeout(() => this.quiet.resolve(), QUIET_MS)
  }
}
