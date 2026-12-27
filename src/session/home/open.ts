import type { RuntimeFilesystem } from '@waffle-os/runtime'
import { HOME } from '../storage'
import { desktopFiles, type DesktopFiles } from './files'

/** A view may release its root early. A boot joins even a root still opening at reset. */
export class DesktopRoots {
  private readonly held = new Set<() => Promise<void>>()

  async open(fs: RuntimeFilesystem, signal: AbortSignal): Promise<DesktopFiles> {
    signal.throwIfAborted()
    const opening = desktopFiles(fs, HOME)
    let files: DesktopFiles | undefined
    let closing: Promise<void> | undefined
    const close = async () => {
      signal.removeEventListener('abort', retire)
      const port = files ?? (await opening.catch(() => undefined))
      await port?.dispose()
      this.held.delete(dispose)
    }
    const dispose = () => (closing ??= close())
    const retire = () => {
      // The session collects a close failure in drain().
      void dispose().catch(() => {})
    }
    this.held.add(dispose)
    signal.addEventListener('abort', retire, { once: true })
    try {
      files = await opening
      signal.throwIfAborted()
      // The guest writes concurrently. Rooted creation assigns root ownership,
      // and only file unlink can check the source version in the mutation.
      const { list, kind, read, removeFile, watch } = files
      return { list, kind, read, removeFile, watch, dispose }
    } catch (error) {
      await dispose()
      throw error
    }
  }

  async drain(): Promise<void> {
    const closing = Array.from(this.held, (dispose) => dispose())
    this.held.clear()
    const results = await Promise.allSettled(closing)
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}
