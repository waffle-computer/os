import type { SystemLoad } from '../src/session/load.ts'

export const PageLoad = { Desktop: 'desktop', Session: 'session' } as const
export type Owner = SystemLoad | (typeof PageLoad)[keyof typeof PageLoad]
export const META_PREFIX = 'waffle-required-'
export const MAIN_STARTED = 'waffle:main'
