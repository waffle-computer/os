import { createEffect, createSignal } from 'solid-js'
import { fileError, Kind, type FileEntry } from '../../session/home/files'
import type { ProduceFile } from '../../session/home/transfer'
import type { PreparedDownload, SaveFile } from './download'
import type { FilesModel } from './model'

interface Download {
  name: string
  bytes: number
  ready?: PreparedDownload
  error?: string
}

/** The mounted view owns its picker, pending destination and any prepared download. */
export function useDownload(model: () => FilesModel, save: () => SaveFile) {
  const [state, setState] = createSignal<Download>()
  let current: AbortController | undefined
  let prepared: PreparedDownload | undefined

  function dismiss() {
    current?.abort()
    current = undefined
    const previous = prepared
    prepared = undefined
    setState(undefined)
    if (previous) void previous.dispose().catch(reportError)
  }

  createEffect(model, () => dismiss)

  async function start(entry: FileEntry) {
    const download = model().download
    if (!download || current) return
    current = new AbortController()
    const { signal } = current
    const name = entry.kind === Kind.Directory ? entry.name + '.tar' : entry.name
    let bytes = 0
    setState({ name, bytes })
    const produce: ProduceFile = (write, active) =>
      download(
        entry,
        async (chunk) => {
          await write(chunk)
          bytes += chunk.byteLength
          if (!signal.aborted) setState({ name, bytes })
        },
        active,
      )
    try {
      const ready = await save()(name, produce, signal)
      if (signal.aborted) return await ready?.dispose()
      if (!ready) return dismiss()
      prepared = ready
      setState({ name, bytes, ready })
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof DOMException && error.name === 'AbortError') return dismiss()
      setState({ name, bytes, error: fileError(error) })
    }
  }

  return { state, start, dismiss }
}
