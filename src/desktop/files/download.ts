import type { ProduceFile } from '../../session/home/transfer'

/** A browser without a save picker needs a separate gesture to save the prepared file. */
export interface PreparedDownload {
  readonly url: string
  readonly dispose: () => Promise<void>
}

export type SaveFile = (
  name: string,
  produce: ProduceFile,
  signal: AbortSignal,
) => Promise<PreparedDownload | undefined>
