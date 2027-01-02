import { Terminal, type GhosttyWebGpuTerminalOptions } from 'ghostty-webgpu'
import bridgeFile from 'ghostty-webgpu/bridge.wasm?url'
import { GhosttyRuntime } from 'ghostty-webgpu/core'
import emulatorFile from 'ghostty-webgpu/ghostty-vt.wasm?url'
import { loadWasmFiles, type FetchFile } from './asset'
import { TerminalStyles } from './appearance'
import { PreparedTerminal, Proposals, type TerminalGeometry } from './parser'
import type { PromptObserver } from './prompt'
import { mountView, type ViewCallbacks, type MirrorStart } from './view'

export type { PreparedTerminal } from './parser'

const DENY = 'denied'

type RendererMode = GhosttyWebGpuTerminalOptions['rendererMode']

interface Callbacks extends ViewCallbacks {
  readonly prompt?: () => PromptObserver
  readonly initial: TerminalGeometry
  readonly styles?: TerminalStyles
  readonly rendererMode?: RendererMode
  /** A terminal that is already in the container. Without it, a new one is made. */
  readonly prepared?: PreparedTerminal
  /** Ends the downloads for a new terminal. */
  readonly signal?: AbortSignal
  /** Downloads the emulator. The page can have asked for it already. */
  readonly request?: FetchFile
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

/** Open a blank parser or resume a snapshot without overriding its grid or colors. */
async function create(
  mount: HTMLElement,
  styles: TerminalStyles,
  {
    signal,
    request,
    rendererMode,
    initial,
    prompt,
  }: Partial<Pick<Callbacks, 'signal' | 'request' | 'rendererMode' | 'initial' | 'prompt'>>,
  start?: MirrorStart,
) {
  signal?.throwIfAborted()
  const appearance = styles.snapshot()
  const { font, theme } = appearance
  const sizes = initial && new Proposals(initial, start?.proposal)
  const state = start?.frame.state
  const size = start?.frame ?? initial
  const grid = size && { columns: size.cols, rows: size.rows }
  const defaults = state ? {} : { theme, grid }
  // Not awaited first, so that the renderer downloads while the emulator does.
  const terminal = await Terminal.create({
    autoFit: sizes?.offer,
    serializable: Boolean(initial),
    state,
    rendererMode,
    appearance: { ...defaults, font, backgroundOpacity: 0 },
    clipboardWrite: () => DENY,
    runtime: { kind: 'borrowed', runtime: sharedEmulator(signal, request) },
  })
  const { columns, rows } = terminal.appearance.grid
  const prepared = new PreparedTerminal(
    mount,
    terminal,
    appearance,
    styles,
    sizes ?? new Proposals({ cols: columns, rows }),
    start?.grant,
    prompt?.(),
  )
  try {
    await prepared.open(signal)
    if (start && !prepared.matches(start.frame)) throw new Error('Unexpected terminal state size')
    return prepared
  } catch (error) {
    prepared.dispose()
    throw error
  }
}

/** Downloads what every terminal needs, and sets one up to draw in `mount`. */
export function prepareTerminal(
  mount: HTMLElement,
  styles: TerminalStyles,
  signal?: AbortSignal,
  request?: FetchFile,
  initial?: TerminalGeometry,
  prompt?: () => PromptObserver,
): Promise<PreparedTerminal> {
  // A standalone preview has no session. Ghostty owns its fit.
  return create(mount, styles, { signal, request, initial, prompt })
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
  const initial = callbacks.prepared ?? (await create(container, styles, callbacks))
  try {
    if (callbacks.prepared) await resized(container)
    callbacks.signal?.throwIfAborted()
    const { request, rendererMode, initial: origin, prompt } = callbacks
    return mountView(initial, callbacks, (mount, start, signal) =>
      create(mount, styles, { request, rendererMode, initial: origin, signal, prompt }, start),
    )
  } catch (error) {
    initial.dispose()
    throw error
  }
}

export type View = Awaited<ReturnType<typeof openTerminal>>
