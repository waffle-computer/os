import { checkContext, describe, Phase, sentences } from '../session/state'
import { FailedLoad, SystemLoad, type EarlyFilesPort, type ObserveLoad } from '../session/load'
import type { Session } from '../session/session'
import { WorkerGroup } from '../early/contract'
import { earlyFetch, workerFiles } from '../early/downloads'
import { checkNamedScripts, requiredLoad } from '../update/load'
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
  #expired = Promise.resolve(false)
  #check?: Promise<boolean>

  /**
   * Whether an update removed the session's files. Settles once the import has loaded, has failed
   * and been checked, or was given up.
   */
  get expired(): Promise<boolean> {
    return this.#expired
  }

  /** The check of an import that has failed. It goes on until the import is given up. */
  get check(): Promise<boolean> | undefined {
    return this.#check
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
    const expired = Promise.withResolvers<boolean>()
    this.#expired = expired.promise
    const onAbort = () => {
      expired.resolve(false)
      done.resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.#run(load, signal, expired.resolve).then(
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

  async #run(
    load: (signal: AbortSignal) => Promise<Session>,
    signal: AbortSignal,
    settleExpired: (expired: boolean) => void,
  ): Promise<void> {
    let session: Session
    try {
      session = await load(signal)
    } catch (cause) {
      await this.#handleFailure(cause, signal, settleExpired)
      return
    }
    // The console's gate can wait for this answer, so it comes first.
    settleExpired(false)
    if (signal.aborted) return
    const gate = this.beforeDeliver?.()
    if (gate && !(await waitGate(gate, signal))) return
    if (signal.aborted) return
    if (this.#opening?.signal === signal) this.#opening = undefined
    this.ready(session)
  }

  async #handleFailure(
    cause: unknown,
    signal: AbortSignal,
    settleExpired: (expired: boolean) => void,
  ): Promise<void> {
    if (signal.aborted) return
    if (cause instanceof FailedLoad) this.#check = cause.late
    const error = cause instanceof FailedLoad ? cause.error : cause
    const verified = cause instanceof FailedLoad && (await cause.verified.catch(() => false))
    if (signal.aborted) return
    settleExpired(verified)
    if (verified) {
      this.#offer(signal, describe(error))
      return
    }
    const gate = this.beforeDeliver?.()
    if (gate && !(await waitGate(gate, signal))) return
    if (signal.aborted) return
    this.failed(sentences(describe(error), LOAD_HINT))
    if (cause instanceof FailedLoad) void this.#offerLate(cause, signal)
  }

  /** Retry gives up this import, and any later answer about it. */
  async #offerLate({ error, late }: FailedLoad, signal: AbortSignal): Promise<void> {
    if ((await late) && !signal.aborted) this.#offer(signal, describe(error))
  }

  /** The console's own files prove the update, so the session is not needed from here. */
  offerReload(error: unknown): void {
    this.#offer(this.#replace(), describe(error))
  }

  dispose(): void {
    this.#opening?.abort()
    this.#opening = undefined
    this.#check = undefined
  }

  #replace() {
    this.dispose()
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
    | 'onShellStarted'
    | 'onOutputError'
    | 'onSaveError'
    | 'onStopping'
    | 'onChange'
  >
>

/** How the page shows a session. `firstWindowTitle` is only for Desktop mode. */
type PageConnection = PageHooks & Pick<Session, 'firstWindowTitle'>

const observeLoad: ObserveLoad = async (owner, load, signal) => {
  if (owner === SystemLoad.Boot) await workerFiles(WorkerGroup.Processes)
  return requiredLoad(owner, load, signal)
}

const earlyFiles: EarlyFilesPort = {
  request: earlyFetch,
  async beforeWorkers(signal) {
    await workerFiles(WorkerGroup.Storage)
    await checkNamedScripts(signal)
  },
}

/** Connect once per page. Keep the output sink and stopping callback through the final drain. */
export function connectSession(
  session: Session,
  doc: Document,
  output: NonNullable<Session['output']>,
  hooks: PageConnection,
  signal: AbortSignal,
): void {
  signal.throwIfAborted()
  const owned = {
    ...hooks,
    output,
    observeLoad,
    earlyFiles,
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
