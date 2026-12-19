import { FailedLoad } from '../session/load'
import type { Session } from '../session/session'
import { checkContext, describe, sentences } from '../session/storage'
import { requiredLoad } from '../update/load'
import { PageLoad } from '../../scripts/update-contract'

const LOAD_HINT = 'Open this page in its own HTTPS tab and retry.'

async function browser(signal: AbortSignal): Promise<Session> {
  checkContext(globalThis.isSecureContext, globalThis.crossOriginIsolated, self === top)
  const module = await requiredLoad(PageLoad.Session, () => import('../session/browser'), signal)
  return module.session
}

/** The page owns one pending import or navigation, even as its buttons are replaced. */
export class SessionStart {
  #opening?: AbortController

  constructor(
    private readonly ready: (session: Session) => void,
    private readonly failed: (message: string, reload?: () => void) => void,
    private readonly navigate: () => Promise<never>,
  ) {}

  async open(load = browser): Promise<void> {
    const signal = this.#replace()
    let session: Session
    try {
      session = await load(signal)
    } catch (cause) {
      if (signal.aborted) return
      const error = cause instanceof FailedLoad ? cause.error : cause
      const verified = cause instanceof FailedLoad && (await cause.verified)
      if (signal.aborted) return
      if (verified) this.#offer(signal, describe(error))
      else this.failed(sentences(describe(error), LOAD_HINT))
      return
    }
    if (signal.aborted) return
    this.#opening = undefined
    this.ready(session)
  }

  #replace() {
    this.#opening?.abort()
    this.#opening = new AbortController()
    return this.#opening.signal
  }

  #offer(signal: AbortSignal, message: string, detail?: string): void {
    this.failed(sentences(message, detail), () => {
      if (signal.aborted || signal !== this.#opening?.signal) return
      void this.#reload(this.#replace(), message)
    })
  }

  async #reload(signal: AbortSignal, message: string): Promise<void> {
    try {
      await this.navigate()
    } catch (error) {
      if (!signal.aborted) this.#offer(signal, message, describe(error))
    }
  }
}
