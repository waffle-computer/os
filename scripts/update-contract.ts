import type { SystemLoad } from '../src/session/load.ts'

export const PageLoad = {
  Bootloader: 'bootloader',
  Desktop: 'desktop',
  Console: 'console',
  Session: 'session',
} as const
export type Owner = SystemLoad | (typeof PageLoad)[keyof typeof PageLoad]
export const META_PREFIX = 'waffle-required-'
/** The Workers of a boot, listed like the files of a load. */
export const BOOT_WORKERS = 'workers'
export const MAIN_STARTED = 'waffle:main'
export const BOOT_ABORT = 'waffle:boot-abort'
