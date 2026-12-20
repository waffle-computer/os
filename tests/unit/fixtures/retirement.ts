import { siteData } from '../../../src/session/site-data'
import type { State } from '../../../src/session/state'
import { fixture, RELOAD } from '../fixture'
import { Site } from '../site'

export function retirement() {
  const h = fixture()
  const { platform, session } = h
  const site = new Site()
  const { acquire } = siteData(site.host)
  const grants: AbortSignal[] = []
  const releases: AbortSignal[] = []
  platform.site.acquire = async (signal) => {
    const unlock = await acquire(signal)
    grants.push(signal)
    return () => {
      releases.push(signal)
      unlock()
    }
  }
  platform.site.reload = async () => {
    h.events.push(RELOAD)
    throw new Error('Unexpected navigation')
  }

  const seen: State[] = []
  session.onChange = (state) => seen.push(state)
  return Object.assign(h, { site, grants, releases, seen })
}

export type Retirement = ReturnType<typeof retirement>
