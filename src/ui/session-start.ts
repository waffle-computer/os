import { Phase } from '../session/state'
import { FailedLoad } from '../session/load'
import type { Session } from '../session/session'
import { checkContext, describe, sentences } from '../session/storage'
import { requiredLoad } from '../update/load'
import { PageLoad } from '../../scripts/update-contract'

const LOAD_HINT = 'Open this page in its own HTTPS tab and retry.'

export async function loadSession(
  signal?: AbortSignal,
  load: () => Promise<{ readonly session: Session }> = () => import('../session/browser'),
): Promise<Session> {
  checkContext(globalThis.isSecureContext, globalThis.crossOriginIsolated, self === top)
  const module = await requiredLoad(PageLoad.Session, load, signal)
  return module.session
}

function waitGate(gate: Promise<void>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    void gate.catch(() => {})
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    gate.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(!signal.aborted)
      },
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(false)
      },
    )
  })
}

/** The page owns one pending import or navigation, even as its buttons are replaced. */
export class SessionStart {
  #opening?: AbortController
  #verifying?: Promise<boolean>

  get verifying(): Promise<boolean> | undefined {
    return this.#verifying
  }

  constructor(
    private readonly ready: (session: Session) => void,
    private readonly failed: (message: string, reload?: () => void) => void,
    private readonly navigate: () => Promise<never>,
    private readonly beforeDeliver?: () => Promise<void> | void,
  ) {}

  open(load: (signal: AbortSignal) => Promise<Session> = loadSession): Promise<void> {
    const signal = this.#replace()
    const done = Promise.withResolvers<void>()
    const onAbort = () => done.resolve()
    signal.addEventListener('abort', onAbort, { once: true })
    this.#run(load, signal).then(
      () => {
        signal.removeEventListener('abort', onAbort)
        done.resolve()
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) {
          done.resolve()
          return
        }
        done.reject(error)
      },
    )
    return done.promise
  }

  async #run(load: (signal: AbortSignal) => Promise<Session>, signal: AbortSignal): Promise<void> {
    let session: Session
    try {
      session = await load(signal)
    } catch (cause) {
      await this.#handleFailure(cause, signal)
      return
    }
    if (signal.aborted) return
    const gate = this.beforeDeliver?.()
    if (gate && !(await waitGate(gate, signal))) return
    if (signal.aborted) return
    if (this.#opening?.signal === signal) this.#opening = undefined
    this.ready(session)
  }

  async #handleFailure(cause: unknown, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    const error = cause instanceof FailedLoad ? cause.error : cause
    let verified = false
    if (cause instanceof FailedLoad) {
      const check = cause.verified.catch(() => false)
      this.#verifying = check
      try {
        verified = await check
      } finally {
        if (this.#verifying === check) this.#verifying = undefined
      }
    }
    if (signal.aborted) return
    if (verified) {
      this.#offer(signal, describe(error))
      return
    }
    const gate = this.beforeDeliver?.()
    if (gate && !(await waitGate(gate, signal))) return
    if (signal.aborted) return
    this.failed(sentences(describe(error), LOAD_HINT))
  }

  dispose(): void {
    this.#opening?.abort()
    this.#opening = undefined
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

type PageHooks = Required<
  Pick<
    Session,
    | 'onBeforeLocalConsole'
    | 'onPrimaryExited'
    | 'onOutputError'
    | 'onSaveError'
    | 'onStopping'
    | 'onChange'
  >
>

/** Connect once per page. Keep the output sink and stopping callback through the final drain. */
export function connectSession(
  session: Session,
  doc: Document,
  output: NonNullable<Session['output']>,
  hooks: PageHooks,
  signal: AbortSignal,
): void {
  signal.throwIfAborted()
  const owned = {
    ...hooks,
    output,
    observeLoad: requiredLoad,
    confirmations: session.confirmations,
  }
  Object.assign(session, owned)
  signal.addEventListener(
    'abort',
    () => {
      for (const key of Object.keys(owned) as (keyof typeof owned)[]) {
        if (session[key] === owned[key]) session[key] = undefined
      }
    },
    { once: true },
  )
  doc.addEventListener(
    'visibilitychange',
    () => {
      if (doc.hidden && session.state.phase === Phase.Ready && !session.state.closing)
        void session.checkpoint()
    },
    { signal },
  )
}
