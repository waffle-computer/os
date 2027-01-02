import { expect, spyOn, test } from 'bun:test'
import type { ManagedTerminalPort } from '../../../src/session/session'
import { INITIAL_GRID, type TerminalGeometry } from '../../../src/session/terminal-display'
import { TerminalIo } from '../../../src/session/terminal-io'
import { MAIN_OUTPUT } from '../../../src/wm'
import { openFakeTerminal, setFakeTerminalOpener } from '../fixtures/desktop'
import {
  createSecondaryDesktop,
  nextMacrotask,
  stubDesktopWindowApis,
} from '../ui/desktop-test-helpers'
import type { FakeDocument } from '../wm/fake-dom'
import { desktop } from './live-harness'

const source = { cols: 91, rows: 33 }
const destination = { cols: 127, rows: 42 }
const recovery = { cols: 86, rows: 29 }

/** The view can report a final fit before the destination's first drawing succeeds. */
function movingView() {
  const preparing = Promise.withResolvers<void>()
  const paint = Promise.withResolvers<void>()
  let propose!: (size: TerminalGeometry) => void
  setFakeTerminalOpener(async (mount, callbacks) => {
    const view = await openFakeTerminal(mount, callbacks)
    const field = view.inputField()
    let latest = INITIAL_GRID
    propose = (size) => {
      latest = size
      callbacks.resize(size.cols, size.rows)
    }
    return Object.assign(view, {
      proposal: () => latest,
      async moveTo(next: HTMLElement) {
        next.append(next.ownerDocument.adoptNode(field))
      },
      async prepare() {
        if (field.ownerDocument === mount.ownerDocument) return propose(recovery)
        propose(destination)
        preparing.resolve()
        await paint.promise
      },
    })
  })
  return {
    preparing: preparing.promise,
    resizeSource: () => propose(source),
    paint,
    [Symbol.dispose]() {
      paint.resolve()
      setFakeTerminalOpener()
    },
  }
}

test.each(['commit', 'rollback'])(
  'a port opened during a move sees only accepted fits (%s)',
  async (outcome) => {
    const h = desktop()
    const parent = h.page.roots.main.ownerDocument as unknown as FakeDocument
    const { requestAnimationFrame } = parent.defaultView as unknown as Window
    stubDesktopWindowApis(parent)
    Object.assign(parent.defaultView, { requestAnimationFrame })
    const popup = createSecondaryDesktop(parent)
    const opening = Promise.withResolvers<ManagedTerminalPort | null>()
    try {
      await h.start()
      const { wm, terminals } = h.context()
      const { output } = wm.attachDesktop(popup.child)
      using view = movingView()
      const requested = Promise.withResolvers<TerminalGeometry>()
      using open = spyOn(h.app.session, 'openExtraTerminal')
      open.mockImplementation((size) => {
        requested.resolve(size)
        return opening.promise
      })
      const admitted = terminals.open()
      const io = new TerminalIo(await requested.promise)
      using resize = spyOn(io, 'resize')
      const id = wm.engine.focusedId!
      view.resizeSource()
      terminals.transfers.choose(id, wm.views.mountOf(id)!, output)
      await view.preparing
      opening.resolve({ io, tty: 'extra', generation: 1, close: async () => {} })
      expect(await admitted).toBe(id)
      expect(io.geometry).toEqual(source)
      const failed = outcome === 'rollback'
      if (failed) view.paint.reject(new Error('Destination drawing failed'))
      else view.paint.resolve()
      await nextMacrotask()
      const committed = failed ? recovery : destination
      expect(wm.engine.get(id)?.output).toBe(failed ? MAIN_OUTPUT : output.id)
      expect(resize.mock.calls).toEqual([
        [source.cols, source.rows],
        [committed.cols, committed.rows],
      ])
    } finally {
      opening.resolve(null)
      popup.close()
      await h.shutdown()
    }
  },
)
