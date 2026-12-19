/** Required lazy imports at the runtime calls that can prevent a boot. */
export const SystemLoad = { Network: 'network', Listener: 'listener', Boot: 'boot' } as const
export type SystemLoad = (typeof SystemLoad)[keyof typeof SystemLoad]

/** The page can check a failed load without keeping the runtime alive for the answer. */
export class FailedLoad {
  constructor(
    readonly error: unknown,
    readonly verified: Promise<boolean>,
  ) {}
}

export type ObserveLoad = <T>(
  owner: SystemLoad,
  load: () => Promise<T>,
  signal: AbortSignal,
) => Promise<T>
