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
