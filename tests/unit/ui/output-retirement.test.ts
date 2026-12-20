import { describe, expect, test } from 'bun:test'
import type { View } from '../../../src/terminal/terminal'
import {
  DesktopOutputs,
  type DesktopOutput,
  type OutputRetirementParticipant,
} from '../../../src/ui/shell/outputs'
import { ShellWm } from '../../../src/ui/shell/wm'
import { TerminalTransfers, type TerminalClient } from '../../../src/ui/terminal-transfer'
import {
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  ShellMode,
  WindowKind,
  WmCommandKind,
  WmEngine,
  WmViews,
  type WmParts,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeDocument, type FakeElement } from '../wm/fake-dom'
import {
  createSecondaryDesktop,
  nextMacrotask,
  stubDesktopWindowApis,
} from './desktop-test-helpers'

const TERM_ID = 'terminal-1'
const WAYLAND_ID = 'wl-1'

function remountOnMain(env: ReturnType<typeof setupEnvironment>, id: string): void {
  const mainMount = env.mainDoc.createElement('div') as unknown as HTMLElement
  env.views.registerMount(id, mainMount)
  expect(env.views.refreshMount(id, mainMount)).toBe(true)
}

function setupEnvironment() {
  const mainDoc = new FakeDocument()
  stubDesktopWindowApis(mainDoc)
  const mainStage = mainDoc.createElement('div')
  mainDoc.body.append(mainStage)
  const mainAbort = new AbortController()
  const outputs = new DesktopOutputs(mainStage as unknown as HTMLElement, mainAbort.signal)
  const events: string[] = []
  const engine = new WmEngine(
    {
      configure() {},
      focusChanged(id) {
        events.push(`wm:focus:${id ?? 'none'}`)
      },
      focusRefreshed(id) {
        events.push(`wm:refresh:${id}`)
      },
      closeRequested() {},
      layerDismissed() {},
      arranged() {},
    },
    { clock: outputs.clock, viewport: DEFAULT_VIEWPORT },
  )
  const views = new WmViews({
    engine,
    clock: outputs.clock,
    client: () => null,
    onNewTerminal() {},
    onToggleConsole() {},
    onToggleOverview: () => false,
    onLayoutApplied() {},
    onWindowHeld() {},
  })
  const parts: WmParts = {
    ...defaultWindowParts,
    footer: { height: () => 0, picture: () => null, cover() {} },
  }
  const mainRoot = views.attachOutput(
    MAIN_OUTPUT,
    mainStage as unknown as HTMLElement,
    mainAbort.signal,
  )
  mainRoot.present(parts, mainAbort.signal)

  const clients = new Map<string, TerminalClient>()
  const transfers = new TerminalTransfers({ engine, views, outputs }, clients, () => true)

  function openTerminalOn(outputId: string, id = TERM_ID) {
    const doc = outputs.get(outputId)!.stage.ownerDocument
    const mount = doc.createElement('div')
    const moves: { next: HTMLElement; done: PromiseWithResolvers<void> }[] = []
    const drawings: PromiseWithResolvers<void>[] = []
    const view = {
      moveTo(next: HTMLElement) {
        const done = Promise.withResolvers<void>()
        moves.push({ next, done })
        return done.promise
      },
      prepare() {
        const draw = Promise.withResolvers<void>()
        drawings.push(draw)
        return draw.promise
      },
      focus: () => events.push(`term:focus:${id}`),
      retireRoute: () => events.push(`term:retire:${id}`),
      covered: () => events.push(`term:covered:${id}`),
      reveal: () => events.push(`term:reveal:${id}`),
    }
    const term: TerminalClient = {
      id,
      mount,
      field: undefined,
      view: view as unknown as View,
    }
    clients.set(id, term)
    views.registerMount(id, mount)
    engine.run([
      { kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.Terminal, output: outputId },
    ])
    engine.frame.flush()
    return { term, moves, drawings }
  }

  function openWaylandOn(outputId: string, id = WAYLAND_ID) {
    const doc = outputs.get(outputId)!.stage.ownerDocument
    const mount = doc.createElement('div')
    views.registerMount(id, mount)
    engine.run([
      { kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.Wayland, output: outputId },
    ])
    engine.frame.flush()
    return { id, mount }
  }

  return {
    mainDoc,
    mainStage,
    mainAbort,
    outputs,
    engine,
    views,
    parts,
    clients,
    transfers,
    events,
    openTerminalOn,
    openWaylandOn,
    attachSecondary() {
      const sec = createSecondaryDesktop(mainDoc)
      const attached = outputs.attach(sec.child, engine, views, parts)
      return { ...sec, ...attached }
    },
  }
}

describe('DesktopOutputs grouped multi-output retirement', () => {
  test('splits synchronous freeze from deferred single DetachOutput outside pagehide/microtasks and spares dying focus', async () => {
    const env = setupEnvironment()
    const side = env.attachSecondary()
    const { term } = env.openTerminalOn(side.output.id)
    const wayland = env.openWaylandOn(side.output.id)

    // Focus a node inside the Wayland mount in the dying secondary document.
    const focused = side.doc.createElement('textarea')
    ;(wayland.mount as unknown as FakeElement).append(focused)
    focused.focus()
    let blurred = false
    focused.blur = () => {
      blurred = true
    }

    let detachCount = 0
    const origRun = env.engine.run.bind(env.engine)
    env.engine.run = (commands) => {
      for (const cmd of commands) {
        if (cmd.kind === WmCommandKind.DetachOutput) detachCount++
      }
      return origRun(commands)
    }

    // Track when binding aborts (after Phase 1 participant freeze).
    const waylandParticipant: OutputRetirementParticipant = {
      retire(lost: DesktopOutput) {
        env.events.push(`wl:freeze:${lost.id}`)
        expect(env.views.mountOf(WAYLAND_ID)).toBe(wayland.mount)
        env.views.unregisterMount(WAYLAND_ID, wayland.mount)
        return {
          fallback() {
            env.events.push('wl:fallback')
            remountOnMain(env, WAYLAND_ID)
          },
          restoreFocus(focusedId) {
            env.events.push(`wl:restoreFocus:${focusedId}`)
          },
        }
      },
    }
    env.outputs.registerRetirement(waylandParticipant)
    env.events.length = 0

    // Trigger secondary document abort (simulating pagehide).
    side.close()

    // Phase 1 happened synchronously: mounts unregistered, zero blur/removal in dying doc, NO DetachOutput yet!
    expect(blurred).toBe(false)
    expect((wayland.mount as unknown as FakeElement).isConnected).toBe(true)
    expect(env.views.mountOf(TERM_ID)).toBeUndefined()
    expect(env.views.mountOf(WAYLAND_ID)).toBeUndefined()
    expect(detachCount).toBe(0)
    expect(env.engine.layoutOf(side.output.id)).toBeDefined()
    expect(env.events).toEqual([`term:retire:${TERM_ID}`, `wl:freeze:${side.output.id}`])

    // Still deferred after microtasks (strictly outside pagehide and its microtasks!).
    await Promise.resolve()
    await Promise.resolve()
    expect(detachCount).toBe(0)
    expect(env.engine.layoutOf(side.output.id)).toBeDefined()

    // Phase 2 runs in the next macrotask on surviving Main: ONE single DetachOutput + grouped fallbacks + focus!
    await nextMacrotask()
    expect(detachCount).toBe(1)
    expect(env.engine.layoutOf(side.output.id)).toBeUndefined()
    expect(env.engine.get(TERM_ID)?.output).toBe(MAIN_OUTPUT)
    expect(env.engine.get(WAYLAND_ID)?.output).toBe(MAIN_OUTPUT)
    // Mixed-client recency preserved: Wayland was opened last (front), Terminal behind it.
    expect(env.engine.frame.get().outputs.get(MAIN_OUTPUT)!.recentIds).toEqual([
      WAYLAND_ID,
      TERM_ID,
    ])
    expect(term.placeholder?.isConnected).toBe(true)
    expect(env.views.mountOf(WAYLAND_ID)?.ownerDocument).toBe(env.mainDoc as unknown as Document)
    // Refresh happened before focus restoration!
    expect(env.events.indexOf('wl:fallback')).toBeLessThan(
      env.events.indexOf(`wl:restoreFocus:${WAYLAND_ID}`),
    )

    env.mainAbort.abort()
  })

  test('preserves mixed-client recency when Terminal is in front and Wayland is behind', async () => {
    const env = setupEnvironment()
    const side = env.attachSecondary()
    env.openWaylandOn(side.output.id)
    const { moves, drawings } = env.openTerminalOn(side.output.id)

    let waylandRestoredFocus = false
    env.outputs.registerRetirement({
      retire() {
        const current = env.views.mountOf(WAYLAND_ID)
        if (current) env.views.unregisterMount(WAYLAND_ID, current)
        return {
          fallback() {
            const mainMount = env.mainDoc.createElement('div') as unknown as HTMLElement
            env.views.registerMount(WAYLAND_ID, mainMount)
            env.views.refreshMount(WAYLAND_ID, mainMount)
          },
          restoreFocus(focusedId) {
            if (focusedId === WAYLAND_ID) waylandRestoredFocus = true
          },
        }
      },
    })

    side.close()
    await nextMacrotask()

    expect(env.engine.frame.get().outputs.get(MAIN_OUTPUT)!.recentIds).toEqual([
      TERM_ID,
      WAYLAND_ID,
    ])
    expect(env.engine.focusedId).toBe(TERM_ID)
    expect(waylandRestoredFocus).toBe(false)

    // Terminal completes its private async renderer swap and takes focus.
    expect(moves).toHaveLength(1)
    moves[0]!.done.resolve()
    await nextMacrotask()
    drawings[0]!.resolve()
    await nextMacrotask()
    expect(env.events).toContain(`term:focus:${TERM_ID}`)

    env.mainAbort.abort()
  })

  test('rechecks participant registration and main liveness between Phase 1 and Phase 2 callbacks', async () => {
    const env = setupEnvironment()
    const side = env.attachSecondary()
    const calls: string[] = []

    const p1Abort = new AbortController()
    const p2Abort = new AbortController()

    env.outputs.registerRetirement(
      {
        retire() {
          calls.push('p1:freeze')
          return () => {
            calls.push('p1:fallback')
            // Unregister p2 dynamically during p1's callback!
            p2Abort.abort()
          }
        },
      },
      p1Abort.signal,
    )
    env.outputs.registerRetirement(
      {
        retire() {
          calls.push('p2:freeze')
          return () => calls.push('p2:fallback')
        },
      },
      p2Abort.signal,
    )

    side.close()
    expect(calls).toEqual(['p1:freeze', 'p2:freeze'])

    await nextMacrotask()
    // p2 was unregistered during p1's fallback, so p2's fallback must be skipped!
    expect(calls).toEqual(['p1:freeze', 'p2:freeze', 'p1:fallback'])

    // If Main aborts before Phase 2 fires, Phase 2 performs zero work.
    const side2 = env.attachSecondary()
    const deadCalls: string[] = []
    env.outputs.registerRetirement({
      retire() {
        deadCalls.push('freeze')
        return () => deadCalls.push('fallback')
      },
    })
    side2.close()
    env.mainAbort.abort()
    await nextMacrotask()
    expect(deadCalls).toEqual(['freeze'])
  })

  test('isolates Phase 2 participant and per-terminal errors so remaining fallbacks, flush, and focus restore complete', async () => {
    const env = setupEnvironment()
    const side = env.attachSecondary()
    const firstTerm = env.openTerminalOn(side.output.id, 'terminal-1')
    const secondTerm = env.openTerminalOn(side.output.id, 'terminal-2')
    const wayland = env.openWaylandOn(side.output.id)

    // Force terminal-1 placement to fail during Phase 2 #park so we verify terminal-2 still parks.
    const origRefresh = env.views.refreshMount.bind(env.views)
    env.views.refreshMount = (id, el) => {
      if (id === 'terminal-1') return false
      return origRefresh(id, el)
    }

    const calls: string[] = []
    env.outputs.registerRetirement({
      retire() {
        return {
          fallback() {
            calls.push('throwing-participant:fallback')
            throw new Error('participant boom')
          },
        }
      },
    })
    env.outputs.registerRetirement({
      retire() {
        env.views.unregisterMount(WAYLAND_ID, wayland.mount)
        return {
          fallback() {
            calls.push('wayland:fallback')
            remountOnMain(env, WAYLAND_ID)
          },
          restoreFocus(focusedId) {
            calls.push(`wayland:restoreFocus:${focusedId}`)
          },
        }
      },
    })

    // Intercept the deferred Phase 2 task so we can assert the first error is rethrown after cleanup.
    let caught: unknown
    const origAfterRun = env.engine.afterRun.bind(env.engine)
    env.engine.afterRun = (fn) => {
      origAfterRun(() => {
        try {
          fn()
        } catch (error) {
          caught = error
        }
      })
    }

    side.close()
    await nextMacrotask()

    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('Could not place terminal')
    // Terminal-1 failed in #register, yet terminal-2 was cleared from #retiring, parked on Main, and started recovery!
    expect(firstTerm.moves).toHaveLength(0)
    expect(secondTerm.term.placeholder?.isConnected).toBe(true)
    expect(secondTerm.moves).toHaveLength(1)
    expect(env.views.mountOf('terminal-2')).toBe(secondTerm.term.placeholder)
    // Later Wayland participant fallback, final flush, and post-flush focus restore still ran!
    expect(calls).toEqual([
      'throwing-participant:fallback',
      'wayland:fallback',
      `wayland:restoreFocus:${WAYLAND_ID}`,
    ])
    expect(env.views.mountOf(WAYLAND_ID)?.ownerDocument).toBe(env.mainDoc as unknown as Document)

    env.mainAbort.abort()
  })

  test('does not invoke restoreFocus when focus belongs to Main or a third desktop', async () => {
    const env = setupEnvironment()
    const side2 = env.attachSecondary()
    const side3 = env.attachSecondary()
    const mainWin = env.openWaylandOn(MAIN_OUTPUT, 'wl-main')
    const side2Win = env.openWaylandOn(side2.output.id, 'wl-2')
    const side3Win = env.openWaylandOn(side3.output.id, 'wl-3')
    expect(mainWin.id).toBe('wl-main')
    expect(side2Win.id).toBe('wl-2')
    expect(side3Win.id).toBe('wl-3')

    const restored: string[] = []
    env.outputs.registerRetirement({
      retire() {
        return {
          restoreFocus(focusedId) {
            restored.push(focusedId)
          },
        }
      },
    })

    // Focus is currently on side3 (wl-3); retiring side2 must NOT call restoreFocus for wl-3!
    expect(env.engine.focusedId).toBe('wl-3')
    side2.close()
    await nextMacrotask()
    expect(env.engine.focusedId).toBe('wl-3')
    expect(restored).toEqual([])

    // Focus Main (wl-main); retiring side3 must NOT call restoreFocus for wl-main!
    env.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-main' }])
    expect(env.engine.focusedId).toBe('wl-main')
    side3.close()
    await nextMacrotask()
    expect(env.engine.focusedId).toBe('wl-main')
    expect(restored).toEqual([])

    env.mainAbort.abort()
  })

  test('ShellWm.compositorPort.outputOf returns undefined once a secondary output retires', () => {
    const mainDoc = new FakeDocument()
    stubDesktopWindowApis(mainDoc)
    Object.assign(mainDoc.defaultView, {
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    })
    const prevResizeObserver = Reflect.get(globalThis, 'ResizeObserver')
    Reflect.set(globalThis, 'ResizeObserver', Reflect.get(mainDoc.defaultView, 'ResizeObserver'))
    const mainStage = mainDoc.createElement('div')
    mainDoc.body.append(mainStage)
    const mainAbort = new AbortController()
    try {
      const wm = new ShellWm(
        mainStage as unknown as HTMLElement,
        ShellMode.Desktop,
        {
          configure() {},
          focusChanged() {},
          focusRefreshed() {},
          closeRequested() {},
          layerDismissed() {},
          layoutApplied() {},
          windowHeld() {},
          newTerminal() {},
          canTransfer: () => false,
          outputDrop() {},
          toggleConsole() {},
          toggleOverview: () => false,
          keyboard: () => null,
        },
        mainAbort.signal,
      )
      wm.present(
        {
          ...defaultWindowParts,
          footer: { height: () => 0, picture: () => null, cover() {} },
        },
        mainAbort.signal,
      )

      const sec = createSecondaryDesktop(mainDoc)
      const { output } = wm.attachDesktop(sec.child)
      wm.engine.run([
        {
          kind: WmCommandKind.AddWindow,
          id: WAYLAND_ID,
          windowKind: WindowKind.Wayland,
          output: output.id,
        },
      ])
      expect(wm.compositorPort.outputOf?.(WAYLAND_ID)).toBe(output.id)

      // Phase 1 abort removes output from DesktopOutputs while engine still points at output.id.
      sec.close()
      expect(wm.engine.get(WAYLAND_ID)?.output).toBe(output.id)
      expect(wm.compositorPort.outputOf?.(WAYLAND_ID)).toBeUndefined()
    } finally {
      mainAbort.abort()
      Reflect.set(globalThis, 'ResizeObserver', prevResizeObserver)
    }
  })
})
