/** Required lazy imports at the runtime calls that can prevent a boot. */
export const SystemLoad = { Network: 'network', Boot: 'boot' } as const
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

export interface ObserveLoad {
  <T>(owner: SystemLoad, load: () => Promise<T>, signal: AbortSignal): Promise<T>
  /** The runtime identifies its own failed downloads, including those before a runtime is ready. */
  file?(error: Error & { readonly url: string }, signal: AbortSignal): FailedLoad | undefined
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
