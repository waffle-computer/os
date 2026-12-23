/** The build puts its list here. */
declare const EARLY_FILES: import('../early/contract').EarlyFiles

declare module 'virtual:terminal-backends' {
  /** The terminal's renderers in the order it tries them. */
  export function automaticGpuBackends(): readonly string[]
}
