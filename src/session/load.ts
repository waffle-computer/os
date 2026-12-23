/** Required lazy imports at the runtime calls that can prevent a boot. */
export const SystemLoad = { Network: 'network', Listener: 'listener', Boot: 'boot' } as const
export type SystemLoad = (typeof SystemLoad)[keyof typeof SystemLoad]

/** The page can check a failed load without keeping the runtime alive for the answer. */
export class FailedLoad {
  constructor(
    readonly error: unknown,
    /** Whether an update removed the file, answered soon enough to hold back the failure for it. */
    readonly verified: Promise<boolean>,
    /** The same check without that limit, for a failure that is already on the screen. */
    readonly late: Promise<boolean> = verified,
    /** Ends the check. Whoever shows the failure calls this when the user moves on. */
    readonly stop: () => void = () => {},
  ) {}
}

export type ObserveLoad = <T>(
  owner: SystemLoad,
  load: () => Promise<T>,
  signal: AbortSignal,
) => Promise<T>

/** Checks the Workers of a start whose `error` names no file. The page may have none to check. */
export type CheckWorkers = (error: unknown, signal?: AbortSignal) => FailedLoad | undefined

/** The check behind a failed start: that of the load which failed, or else one of the Workers. */
export function failedLoad(
  cause: unknown,
  checkWorkers: CheckWorkers | undefined,
  signal: AbortSignal,
): FailedLoad | undefined {
  if (cause instanceof FailedLoad) return cause
  if (!signal.aborted) return checkWorkers?.(cause, signal)
}

/** Runs `load`, watched when the page asked for that. */
export function observed<T>(
  observe: ObserveLoad | undefined,
  owner: SystemLoad,
  load: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return observe ? observe(owner, load, signal) : load()
}

/** Downloads a file and reads the answer. The page can have asked for the file already. */
export type FetchFile = <T>(
  url: string | URL,
  init: { signal: AbortSignal },
  read: (response: Response) => Promise<T>,
) => Promise<T>
