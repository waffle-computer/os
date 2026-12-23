/** A program that a first visit downloads. `sha256` says which version of it is on the disk. */
export interface EarlyProgram {
  readonly url: string
  readonly sha256: string
}

/** The runtime's Workers, by what starts them. */
export const WorkerGroup = {
  /** The support check and the filesystem, as soon as the session opens. */
  Storage: 'storage',
  /** The process service, once the programs are on the disk. */
  Processes: 'processes',
} as const
export type WorkerGroup = (typeof WorkerGroup)[keyof typeof WorkerGroup]

/** What the first prompt needs, in the order a start asks for it. The build makes this list. */
export interface EarlyFiles {
  readonly styles: readonly string[]
  /** What a terminal needs. */
  readonly terminal: readonly string[]
  /** What the first of its GPU renderers needs besides. Which one that is depends on the browser. */
  readonly renderers: Readonly<Record<string, readonly string[]>>
  /** Files that a library downloads by itself. */
  readonly fetched: readonly string[]
  /** Files that the page downloads by itself. */
  readonly downloads: readonly string[]
  /** What the system needs. */
  readonly system: readonly string[]
  /** Each Worker takes its own file out of the browser's cache. */
  readonly workers: Readonly<Record<WorkerGroup, readonly string[]>>
  readonly programs: readonly EarlyProgram[]
}

export interface EarlyDownload {
  readonly response: Promise<Response>
  readonly stop: AbortController
}

/** What the page's inline script leaves for the page's own code. A development server has none. */
export interface EarlyPage {
  /** Downloads that nobody has taken yet, by URL. */
  readonly downloads: Map<string, EarlyDownload>
  /**
   * Settles once the files of a group are in the browser's cache, or did not arrive. The first group
   * also waits for the system's scripts, so that a failure of one is known before a Worker starts.
   */
  readonly workers: Readonly<Record<WorkerGroup, Promise<unknown>>>
  /** Ends the downloads for the Workers. */
  readonly stopWorkers: AbortController
  /** Paths of the named scripts that did not arrive. */
  readonly failed: ReadonlySet<string>
  /** Names the versions of the programs for `INSTALLED_KEY`. */
  readonly programs: string
}

declare global {
  var waffleEarly: EarlyPage | undefined
}

/** Says which programs are on the disk, before any code can read the disk. */
export const INSTALLED_KEY = 'wos-programs'

export function programVersions(programs: readonly EarlyProgram[]): string {
  return programs.map(({ sha256 }) => sha256).join(' ')
}
