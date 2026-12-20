import type { ShellModeValue } from '../wm/core'

export const BOOT_QUERY_PARAM = 'boot'
export const BOOT_MENU_VALUE = 'menu'
export const POST_REVEAL_MS = 120

export const BootTrigger = {
  Query: 'query',
  Interrupt: 'interrupt',
  Panic: 'panic',
} as const
export type BootTriggerValue = (typeof BootTrigger)[keyof typeof BootTrigger]

export const BootState = {
  Post: 'post',
  Menu: 'menu',
} as const
export type BootStateValue = (typeof BootState)[keyof typeof BootState]

export const BootTarget = {
  Desktop: 'desktop',
  Console: 'console',
} as const
export type BootTargetValue = (typeof BootTarget)[keyof typeof BootTarget]

export const BootKey = {
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Prev: 'k',
  Next: 'j',
  Home: 'Home',
  End: 'End',
  Enter: 'Enter',
  Space: ' ',
  Interrupt: 'F2',
  One: '1',
  Two: '2',
} as const
export type BootKeyValue = (typeof BootKey)[keyof typeof BootKey]

export const BootDataset = {
  State: 'bootState',
  Visible: 'bootVisible',
  Interrupt: 'bootInterrupt',
  Selected: 'selected',
  Busy: 'bootBusy',
  Error: 'bootError',
  Target: 'bootTarget',
} as const

export interface FirmwareInfo {
  readonly runtimeVersion: string
  readonly ghosttyVersion: string
  readonly releaseTag: string
  readonly hostInterface: number
  readonly familyCount: number
}

export interface BootMenuOptions {
  readonly root: HTMLElement
  readonly defaultMode: ShellModeValue
  readonly firmware: FirmwareInfo
  readonly trigger: BootTriggerValue
  readonly onBoot: (mode: ShellModeValue) => Promise<void>
}

export interface BootMenuHandle {
  readonly dispose: () => void
}

/** Strip `boot` and either clear `shell` (when persisted) or pin `shell=<mode>` when blocked. */
export function cleanBootUrl(
  href: string,
  mode: ShellModeValue,
  saved: boolean,
  shellParam: string,
): URL {
  const next = new URL(href)
  next.searchParams.delete(BOOT_QUERY_PARAM)
  if (saved) next.searchParams.delete(shellParam)
  else next.searchParams.set(shellParam, mode)
  return next
}
