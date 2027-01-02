import type { SystemLoad } from '../src/session/load.ts'

export const PageLoad = {
  Bootloader: 'bootloader',
  Page: 'page',
  Console: 'console',
  Desktop: 'desktop',
  Presentation: 'presentation',
  TextTerminal: 'text-terminal',
  DesktopTerminal: 'desktop-terminal',
  Session: 'session',
} as const
export type Owner = SystemLoad | (typeof PageLoad)[keyof typeof PageLoad]
export const META_PREFIX = 'waffle-required-'
export const MAIN_STARTED = 'waffle:main'
export const BOOT_ABORT = 'waffle:boot-abort'
