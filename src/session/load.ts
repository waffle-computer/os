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

/** Runs `load`, watched when the page asked for that. */
export function observed<T>(
  observe: ObserveLoad | undefined,
  owner: SystemLoad,
  load: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return observe ? observe(owner, load, signal) : load()
}

/** `fetch`, or what the page puts in its place because it has asked for some files already. */
export type FetchFile = (url: string | URL, init: { signal: AbortSignal }) => Promise<Response>

/** What the page adds to a boot, because it has asked for the first files already. */
export interface EarlyFilesPort {
  readonly request: FetchFile
  /** Runs before the boot's first Worker. It can fail the boot with a `FailedLoad`. */
  beforeWorkers(signal: AbortSignal): Promise<void>
}
