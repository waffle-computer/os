/** A program that a first visit downloads. `sha256` says which version of it is on the disk. */
export interface EarlyProgram {
  readonly url: string
  readonly sha256: string
}

/** What the first prompt needs besides the page and its target. */
export interface EarlyFiles {
  /** What a terminal needs. */
  readonly terminal: readonly string[]
  /** Only a committed Desktop boot chooses a GPU backend or asks for the display. */
  readonly desktop: {
    readonly pixels: readonly string[]
    readonly display: readonly string[]
    readonly renderers: Readonly<Record<string, readonly string[]>>
  }
  /** Files that the terminal downloads through the page. */
  readonly downloads: readonly string[]
  /**
   * The Worker that says whether Workers run here. The runtime gives it five seconds, which it can
   * lose on a slow line while the system downloads. So it goes into the browser's cache before that.
   */
  readonly supportWorker: string
  /** What the system needs. */
  readonly system: readonly string[]
  /** The kernel's code, which the runtime downloads by itself. */
  readonly kernel: string
  readonly programs: readonly EarlyProgram[]
}

/** The build puts `EarlyFiles` into the page as JSON, in an element with this ID. */
export const FIRST_FILES_ID = 'waffle-first-files'
