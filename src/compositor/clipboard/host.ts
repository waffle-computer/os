import type { InputLine } from '../input-line'
import { WorkerInType, type WorkerOutType, type WorkerOutMessage } from '../worker-protocol'

const DEFAULT_CLIPBOARD_MIME = 'text/plain;charset=utf-8'
const CANCELLED = { ok: false, error: 'Selection transfer cancelled' } as const

interface SelectionResult {
  readonly ok: boolean
  readonly text?: string
  readonly error?: string
}

export interface ClipboardExportResult extends SelectionResult {
  readonly denied?: boolean
}

type ClipboardWriter = (text: string) => Promise<void>

async function writeText(text: string): Promise<void> {
  if (!navigator.clipboard?.writeText) {
    throw new DOMException('Clipboard API unavailable', 'NotAllowedError')
  }
  await navigator.clipboard.writeText(text)
}

function isGestureDenial(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.name === 'NotAllowedError' || /denied|permission|gesture|activation/i.test(error.message)
  )
}

/** A browser write cannot be recalled. Its completion and any consent request belong to one view. */
export class HostClipboard {
  readonly #input: InputLine
  readonly #status?: (message: string) => void
  readonly #pending?: (hasPending: boolean) => void
  readonly #waiters = new Map<number, (result: SelectionResult) => void>()
  #nextId = 1
  #text: string | null = null
  #generation = 0

  constructor(
    input: InputLine,
    status?: (message: string) => void,
    pending?: (value: boolean) => void,
  ) {
    this.#input = input
    this.#status = status
    this.#pending = pending
  }

  get hasPending(): boolean {
    return this.#text !== null
  }

  cancel(): void {
    this.#generation++
    for (const waiter of this.#waiters.values()) waiter(CANCELLED)
    this.#waiters.clear()
    this.discard()
  }

  /** Decline this copy without cancelling unrelated selection reads. */
  discard(): void {
    if (this.#text === null) return
    this.#text = null
    this.#pending?.(false)
  }

  receive({
    requestId,
    ok,
    text,
    error,
  }: Extract<WorkerOutMessage, { type: typeof WorkerOutType.SelectionReadResult }>): void {
    this.#waiters.get(requestId)?.({ ok, text, error })
    this.#waiters.delete(requestId)
  }

  read(mimeType = DEFAULT_CLIPBOARD_MIME): Promise<SelectionResult> {
    const requestId = this.#nextId++
    return new Promise((resolve) => {
      this.#waiters.set(requestId, resolve)
      this.#input.post({ type: WorkerInType.ReadSelection, requestId, mimeType })
    })
  }

  async export(write = writeText): Promise<ClipboardExportResult> {
    // A fresh request supersedes the previous buttons and any write still awaiting the browser.
    const generation = ++this.#generation
    this.discard()
    if (generation !== this.#generation) return CANCELLED
    const read = await this.read()
    if (generation !== this.#generation) return CANCELLED
    if (!read.ok || read.text === undefined) {
      return { ok: false, error: read.error ?? 'No active selection' }
    }
    return this.#write(read.text, write, true)
  }

  async confirm(write = writeText): Promise<ClipboardExportResult> {
    if (this.#text === null) return { ok: false, error: 'No pending clipboard export' }
    return this.#write(this.#text, write, false)
  }

  async #write(
    text: string,
    writer: ClipboardWriter,
    ask: boolean,
  ): Promise<ClipboardExportResult> {
    const generation = this.#generation
    const current = () => generation === this.#generation && (ask || this.hasPending)
    try {
      await writer(text)
    } catch (error) {
      if (!current()) return CANCELLED
      const denied = isGestureDenial(error)
      if (denied && ask) {
        this.#text = text
        this.#pending?.(true)
        this.#status?.('Clipboard write denied without a user gesture.')
      }
      return {
        ok: false,
        denied,
        text,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    if (!current()) return CANCELLED
    this.discard()
    this.#status?.('Copied Wayland selection to clipboard.')
    return { ok: true, text }
  }
}
