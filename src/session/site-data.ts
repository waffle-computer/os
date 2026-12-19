import { ANSWER_TIMEOUT_MS, reloadPage } from './reload'

export interface SiteData {
  /** Wait before creating a runtime. Release only after disposing it. */
  acquire(signal: AbortSignal): Promise<() => void>
  reload(): Promise<never>
}

export interface SiteDataHost {
  readonly locks: Pick<LockManager, 'request'>
  reload(): void
}

const RUNNING_LOCK = 'waffle-os-running'

/** An abort cancels a queued request. Once granted, only disposal may release it. */
function acquire(host: SiteDataHost, signal: AbortSignal): Promise<() => void> {
  const grant = Promise.withResolvers<() => void>()
  const release = Promise.withResolvers<void>()
  const held = host.locks.request(RUNNING_LOCK, { mode: 'shared', signal }, (lock) => {
    signal.throwIfAborted()
    if (!lock) throw new Error('The browser refused the workspace storage lock.')
    grant.resolve(release.resolve)
    return release.promise
  })
  held.catch(grant.reject)
  return grant.promise
}

export function siteData(host: SiteDataHost, timeoutMs = ANSWER_TIMEOUT_MS): SiteData {
  return {
    acquire: (signal) => acquire(host, signal),
    reload: () => reloadPage(() => host.reload(), timeoutMs),
  }
}
