import { Terminal, type GhosttyWebGpuTerminalOptions } from 'ghostty-webgpu'
import bridgeFile from 'ghostty-webgpu/bridge.wasm?url'
import { GhosttyRuntime } from 'ghostty-webgpu/core'
import emulatorFile from 'ghostty-webgpu/ghostty-vt.wasm?url'
import { loadWasmFiles, type FetchFile } from './asset'
import { TerminalStyles, type ResolvedTerminalAppearance } from './appearance'
import { connectInput, type TerminalPort } from './input'
import type { TerminalPicture } from './picture'

const BULK = 4096
const DENY = 'denied'
const READY = 'ready'

type RendererMode = GhosttyWebGpuTerminalOptions['rendererMode']

interface Callbacks extends TerminalPort {
  readonly styles?: TerminalStyles
  readonly rendererMode?: RendererMode
  /** Windowed clients can release the drawing surface and restore it on demand. */
  readonly picture?: typeof TerminalPicture
  /** A terminal that is already in the container. Without it, a new one is made. */
  readonly prepared?: PreparedTerminal
  /** Ends the downloads for a new terminal. */
  readonly signal?: AbortSignal
  /** Downloads the emulator. The page can have asked for it already. */
  readonly request?: FetchFile
  resize(cols: number, rows: number): void
}

function connect(terminal: Terminal, callbacks: Callbacks, mount: HTMLElement, unbind: () => void) {
  const { columns, rows } = terminal.geometry()
  callbacks.resize(columns, rows)
  let previousCols = columns
  let previousRows = rows
  const size = terminal.onResize(({ cols, rows }) => {
    if (cols === previousCols && rows === previousRows) return
    previousCols = cols
    previousRows = rows
    callbacks.resize(cols, rows)
  })
  const input = connectInput(terminal, callbacks)
  const picture =
    callbacks.picture && new callbacks.picture(terminal, () => mount, callbacks.report)
  return {
    ...input,
    get mount() {
      return mount
    },
    async moveTo(parent: HTMLElement, signal: AbortSignal) {
      await terminal.moveTo(parent, { signal })
      mount = parent
    },
    async prepare() {
      if ((await terminal.prepareSurface()) !== READY)
        throw new Error('Terminal surface unavailable')
    },
    release: () => picture?.release(),
    show: () => picture?.show(),
    geometry: () => terminal.geometry(),
    clear: () => {
      // Retiring input clears Ctrl. A parser reset may already have the next shell's latch.
      terminal.reset()
    },
    async write(bytes: Uint8Array) {
      if (bytes.length >= BULK) await terminal.writeBatched(bytes)
      else terminal.write(bytes)
      picture?.refreshText()
    },
    visibleLines: () => terminal.visibleLines(),
    dispose() {
      unbind()
      picture?.dispose()
      input.dispose()
      size.dispose()
      terminal.clear()
      terminal.dispose()
    },
  }
}

let emulator: Promise<GhosttyRuntime> | undefined

/** The page fetches the emulator itself, so that a failure says which files did not arrive. */
async function loadEmulator(signal?: AbortSignal, request?: FetchFile): Promise<GhosttyRuntime> {
  const [wasm, bridge] = await loadWasmFiles([emulatorFile, bridgeFile], signal, request)
  return GhosttyRuntime.create({ wasm, bridge })
}

/**
 * The one emulator every terminal runs on, for as long as the page lives. A browser gives a page few
 * WebAssembly memories, and each shell and command needs one. `signal` ends its download.
 */
function sharedEmulator(signal?: AbortSignal, request?: FetchFile): Promise<GhosttyRuntime> {
  emulator ??= loadEmulator(signal, request).catch((error: unknown) => {
    emulator = undefined
    throw error
  })
  return emulator
}

/** A terminal that draws in `mount` and belongs to nothing yet. */
export interface PreparedTerminal {
  readonly mount: HTMLElement
  readonly terminal: Terminal
  readonly appearance: ResolvedTerminalAppearance
}

/** Downloads what every terminal needs, and sets one up to draw in `mount`. */
export async function prepareTerminal(
  mount: HTMLElement,
  styles: TerminalStyles,
  signal?: AbortSignal,
  request?: FetchFile,
  rendererMode?: RendererMode,
): Promise<PreparedTerminal> {
  signal?.throwIfAborted()
  const appearance = styles.snapshot()
  const { font, theme } = appearance
  // Not awaited first, so that the renderer downloads while the emulator does.
  const terminal = await Terminal.create({
    rendererMode,
    appearance: { font, theme, backgroundOpacity: 0 },
    clipboardWrite: () => DENY,
    runtime: { kind: 'borrowed', runtime: sharedEmulator(signal, request) },
  })
  try {
    signal?.throwIfAborted()
    terminal.setAccessibleLabel('Waffle OS terminal')
    await terminal.open(mount)
    signal?.throwIfAborted()
  } catch (error) {
    terminal.dispose()
    throw error
  }
  return { mount, terminal, appearance }
}

/** Until a terminal that moved has the size of its new place. A hidden page lays nothing out. */
function resized({ ownerDocument: doc }: HTMLElement): Promise<void> | void {
  const page = doc.defaultView
  if (!page || doc.hidden) return
  const { promise, resolve } = Promise.withResolvers<void>()
  // The terminal follows its size between this frame's callbacks and the next task.
  page.requestAnimationFrame(() => setTimeout(resolve))
  return promise
}

export async function openTerminal(container: HTMLElement, callbacks: Callbacks) {
  const styles = callbacks.styles ?? new TerminalStyles()
  const { prepared } = callbacks
  if (prepared) await resized(container)
  const { terminal, appearance } =
    prepared ??
    (await prepareTerminal(
      container,
      styles,
      callbacks.signal,
      callbacks.request,
      callbacks.rendererMode,
    ))
  let unbind: (() => void) | undefined
  try {
    unbind = styles.bind(terminal, appearance)
    return connect(terminal, callbacks, container, unbind)
  } catch (error) {
    unbind?.()
    terminal.dispose()
    throw error
  }
}

export type View = Awaited<ReturnType<typeof openTerminal>>
