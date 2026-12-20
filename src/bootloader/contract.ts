import type { ObserveLoad } from '../session/load'
import type { ResetOutcome, State } from '../session/state'
import type { ShellModeValue } from '../wm/core'

export const BOOT_QUERY_PARAM = 'boot'
export const BOOT_MENU_VALUE = 'menu'
export const POST_REVEAL_MS = 120
export const PROBE_TIMEOUT_MS = 2_000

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

export const BootView = {
  Root: 'root',
  Diagnostics: 'diagnostics',
  Reset: 'reset',
} as const
export type BootViewValue = (typeof BootView)[keyof typeof BootView]

export const BootTarget = {
  Desktop: 'desktop',
  Console: 'console',
  Diagnostics: 'diagnostics',
  Reset: 'reset',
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
  Escape: 'Escape',
  Interrupt: 'F2',
  One: '1',
  Two: '2',
  Three: '3',
  Four: '4',
  Copy: 'c',
  Rerun: 'r',
} as const
export type BootKeyValue = (typeof BootKey)[keyof typeof BootKey]

export const ProbeStatus = {
  Pass: 'PASS',
  Warn: 'WARN',
  Fail: 'FAIL',
  Fallback: 'FALLBACK',
  Info: 'INFO',
} as const
export type ProbeStatusValue = (typeof ProbeStatus)[keyof typeof ProbeStatus]

export const ProbeGroup = {
  Capabilities: 'CAPABILITIES',
  Graphics: 'GRAPHICS',
  Storage: 'STORAGE & LOCKS (READ-ONLY)',
  Build: 'BUILD & ENVIRONMENT',
} as const
export type ProbeGroupValue = (typeof ProbeGroup)[keyof typeof ProbeGroup]

export const BootDataset = {
  State: 'bootState',
  View: 'bootView',
  Visible: 'bootVisible',
  Interrupt: 'bootInterrupt',
  Selected: 'selected',
  Busy: 'bootBusy',
  Error: 'bootError',
  Target: 'bootTarget',
  ProbeStatus: 'probeStatus',
  Action: 'bootAction',
} as const

export const DiagnosticsAction = {
  Copy: 'copy',
  Rerun: 'rerun',
  Back: 'back',
} as const
export type DiagnosticsActionValue = (typeof DiagnosticsAction)[keyof typeof DiagnosticsAction]

export const ResetAction = {
  Cancel: 'cancel',
  Confirm: 'confirm',
  Erase: 'erase',
  Retry: 'retry',
  CloseSession: 'close-session',
  StartFresh: 'start-fresh',
  Reload: 'reload',
  BootDesktop: 'boot-desktop',
  BootConsole: 'boot-console',
  Back: 'back',
} as const
export type ResetActionValue = (typeof ResetAction)[keyof typeof ResetAction]

export interface BootSession {
  readonly state: State
  onChange?: (state: State) => void
  observeLoad?: ObserveLoad
  resetOfflineHome(): Promise<ResetOutcome>
  eraseWorkspace(options?: { readonly boot?: boolean }): Promise<void>
  close(): Promise<void>
  startFresh(): Promise<void>
  reloadUpdate(state: State): Promise<void>
}

export interface BootSessionContext {
  readonly sessionTouched: boolean
  readonly session: BootSession | null
}

export interface FirmwareInfo {
  readonly runtimeVersion: string
  readonly ghosttyVersion: string
  readonly releaseTag: string
  readonly hostInterface: number
  readonly familyCount: number
}

export interface DiagnosticProbe {
  readonly label: string
  readonly status: ProbeStatusValue
  readonly detail: string
}

export interface DiagnosticSection {
  readonly title: ProbeGroupValue
  readonly probes: readonly DiagnosticProbe[]
}

export interface DiagnosticsReport {
  readonly timestamp: string
  readonly sections: readonly DiagnosticSection[]
}

export interface ClipboardLike {
  writeText(text: string): Promise<void>
}

export interface BootMenuOptions {
  readonly root: HTMLElement
  readonly defaultMode: ShellModeValue
  readonly firmware: FirmwareInfo
  readonly trigger: BootTriggerValue
  readonly onBoot: (mode: ShellModeValue, context: BootSessionContext) => Promise<void>
  readonly onStaleLoad?: (detail: string) => void
  readonly loadSession?: (signal?: AbortSignal) => Promise<BootSession>
  readonly observeLoad?: ObserveLoad
  readonly runDiagnostics?: (
    firmware: FirmwareInfo,
    signal?: AbortSignal,
  ) => Promise<DiagnosticsReport>
  readonly clipboard?: ClipboardLike | null
}

export interface BootMenuHandle {
  readonly dispose: () => void
}

/** Format the runtime version and host ABI metadata badge text. */
export function formatFirmwareMeta(firmware: FirmwareInfo): string {
  return `v${firmware.runtimeVersion} · ABI ${firmware.hostInterface}`
}

/** Format an unknown thrown value into a concise single-line message. */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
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
