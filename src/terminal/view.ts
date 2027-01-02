import type { TerminalPort } from './input'
import type { PreparedTerminal, TerminalGeometry } from './parser'
import type { TerminalPicture } from './picture'
import { carryCancelledPaste } from './typing'

const READY = 'ready'

export interface ViewCallbacks extends TerminalPort {
  /** Windowed clients can release the drawing surface and restore it on demand. */
  readonly picture?: typeof TerminalPicture
  /** Desktop can reclaim a terminal when its document closes during transfer. */
  currentMount?(): HTMLElement
  /** The window manager also knows about occlusion by other windows. */
  shown?(): boolean
  resize(cols: number, rows: number): void
}

interface TerminalFrame extends TerminalGeometry {
  readonly bytes: Uint8Array
  readonly state?: Uint8Array
  readonly isCut: boolean
  readonly isCurrent: boolean
}

export interface MirrorStart {
  readonly frame: TerminalFrame
  readonly grant: AbortSignal
  readonly proposal: TerminalGeometry
}

type Restore = (
  mount: HTMLElement,
  start: MirrorStart,
  signal: AbortSignal,
) => Promise<PreparedTerminal>

function connect(parser: PreparedTerminal, callbacks: ViewCallbacks, mount: () => HTMLElement) {
  const input = parser.attach(callbacks, callbacks.resize)
  const displayed = parser.grant ? parser.visibleLines : undefined
  const picture =
    callbacks.picture && new callbacks.picture(parser.terminal, mount, callbacks.report, displayed)
  return {
    parser,
    input,
    picture,
    retire(keepIdleFocus = false) {
      parser.conceal()
      picture?.dispose()
      input.setInputEnabled(false, { keepIdleFocus })
    },
    dispose() {
      picture?.dispose()
      input.dispose()
      parser.dispose()
    },
  }
}

/** One mount, one active input route. A mirror restart exchanges the parser, a move keeps it. */
export function mountView(initial: PreparedTerminal, callbacks: ViewCallbacks, restore: Restore) {
  const life = new AbortController()
  let mount = initial.mount
  let active = connect(initial, callbacks, () => mount)
  let enabled = true
  let hidden = false
  let cancelPaint: (() => void) | undefined

  function adopt(parser: PreparedTerminal, signal: AbortSignal) {
    try {
      signal.throwIfAborted()
      return connect(parser, callbacks, () => mount)
    } catch (error) {
      parser.dispose()
      throw error
    }
  }

  function checkOwner(parser: PreparedTerminal, grant: AbortSignal | undefined) {
    life.signal.throwIfAborted()
    grant?.throwIfAborted()
    if (active.parser !== parser || parser.grant !== grant)
      throw new Error('Terminal changed during transfer')
  }

  function propose() {
    const { cols, rows } = active.parser.proposal()
    callbacks.resize(cols, rows)
  }

  async function replace(frame: TerminalFrame, grant: AbortSignal) {
    mount = callbacks.currentMount?.() ?? mount
    const previous = active
    const signal = AbortSignal.any([life.signal, grant])
    previous.retire()
    const old = previous.parser.terminal.element
    if (old) old.hidden = true
    try {
      const start = { frame, grant, proposal: previous.parser.proposal() }
      const parser = await restore(mount, start, signal)
      active = adopt(parser, signal)
    } finally {
      // Restore layout for a borrowed field on failure. Only a fresh picture lifts the cover.
      if (active === previous && old) old.hidden = false
    }
    const current = active
    carryCancelledPaste(previous.parser.terminal.textarea, current.input.inputField())
    previous.dispose()
    current.input.setInputEnabled(false)
    grant.addEventListener(
      'abort',
      () => {
        if (active !== current || current.parser.grant !== grant) return
        // An idle console keeps the focused textarea when it becomes the leader.
        current.retire(true)
      },
      { once: true, signal: life.signal },
    )
    if (hidden) current.picture?.release()
    propose()
  }

  async function write(bytes: Uint8Array) {
    const { parser, picture } = active
    await parser.write(bytes)
    picture?.refreshText()
  }

  /** Flush a live surface at EOF. A device recovery or synchronized output hold can
   * outlive the mirror, so give the browser one paint without waiting for recovery. */
  function finish(grant: AbortSignal) {
    const { parser } = active
    if (life.signal.aborted || grant.aborted || grant !== parser.grant) return
    if (hidden || callbacks.shown?.() === false) return
    const root = parser.terminal.element
    const doc = mount.ownerDocument
    const page = doc.defaultView
    if (
      !page ||
      doc.hidden ||
      !root?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    )
      return
    const drawing = parser.terminal.prepareSurface()
    if (drawing instanceof Promise)
      void drawing.catch((error) => {
        if (!life.signal.aborted && !grant.aborted) callbacks.report(error)
      })
    if (grant.aborted || life.signal.aborted || doc.hidden) return

    const done = Promise.withResolvers<void>()
    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    let frame = page.requestAnimationFrame(() => {
      frame = page.requestAnimationFrame(() => done.resolve())
    })
    cancelPaint = () => done.resolve()
    grant.addEventListener('abort', cancelPaint, options)
    doc.addEventListener('visibilitychange', cancelPaint, options)
    page.addEventListener('pagehide', cancelPaint, options)
    return done.promise.finally(() => {
      cancelPaint = undefined
      listeners.abort()
      page.cancelAnimationFrame(frame)
    })
  }

  const display = {
    finish,
    write,
    applySize: (size: TerminalGeometry) => active.parser.applySize(size),
    serialize: (expected: TerminalGeometry) => active.parser.serialize(expected),
    async frame(frame: TerminalFrame, signal: AbortSignal) {
      signal.throwIfAborted()
      if (frame.state || frame.isCut) await replace(frame, signal)
      signal.throwIfAborted()
      const { parser, input } = active
      if (signal !== parser.grant) throw new Error('Stale terminal frame')
      parser.applySize(frame)
      await write(frame.bytes)
      signal.throwIfAborted()
      if (!frame.isCurrent || !parser.replaying) return
      parser.current()
      if (enabled) input.setInputEnabled(true)
    },
  }

  propose()
  return {
    ...display,
    get mount() {
      return mount
    },
    get keys() {
      return active.input.keys
    },
    get grant() {
      return active.parser.grant
    },
    get focus() {
      return active.input.focus
    },
    get type() {
      return active.input.type
    },
    inputField: () => active.input.inputField(),
    inputEnabled: () => active.input.inputEnabled(),
    setInputEnabled(value: boolean, options?: { keepIdleFocus?: boolean }) {
      enabled = value
      active.input.setInputEnabled(value && !active.parser.replaying, options)
    },
    covered() {
      cancelPaint?.()
      active.input.covered()
    },
    retireRoute: () => active.input.retireRoute(),
    reveal: () => active.input.reveal(),
    proposal: () => active.parser.proposal(),
    geometry: () => active.parser.terminal.geometry(),
    visibleLines: () => active.parser.visibleLines(),
    clear: () => active.parser.clear(),
    async moveTo(parent: HTMLElement, signal: AbortSignal) {
      cancelPaint?.()
      const { parser } = active
      const { grant } = parser
      const move = grant ? AbortSignal.any([signal, grant]) : signal
      await parser.terminal.moveTo(parent, { signal: move })
      checkOwner(parser, grant)
      mount = parent
    },
    async prepare() {
      const { parser } = active
      const { grant } = parser
      const result = await parser.terminal.prepareSurface()
      checkOwner(parser, grant)
      if (result !== READY) throw new Error('Terminal surface unavailable')
    },
    release() {
      cancelPaint?.()
      hidden = true
      active.picture?.release()
    },
    show() {
      hidden = false
      active.picture?.show()
    },
    dispose() {
      if (life.signal.aborted) return
      cancelPaint?.()
      life.abort()
      active.dispose()
    },
  }
}
