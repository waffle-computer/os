import { describe, expect, test } from 'bun:test'
import { defaultWindowParts } from '../../../src/wm/defaults'
import {
  DEFAULT_VIEWPORT,
  DismissReason,
  KeyForwardResult,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  STAND_IN,
  WmCommandKind as Cmd,
  WmShortcut,
  type KeyboardClient,
  type LayerEntry,
} from '../../../src/wm'
import { FakeDocument, FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
import { addTerminal, addWayland, createViews, fakeFooter, type ViewHarness } from './harness'

const SIDE = 'desktop-2'
const CHORD = { altKey: true, shiftKey: true }
const SIZE = { width: 320, height: 240 }

interface SecondaryDesktop {
  readonly doc: FakeDocument
  readonly root: FakeElement
  readonly owner: AbortController
  readonly presentation: AbortController
}

function attachSecondary(h: ViewHarness, id = SIDE): SecondaryDesktop {
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  doc.body.append(root)
  const owner = new AbortController()
  const presentation = new AbortController()
  h.engine.run([{ kind: Cmd.AttachOutput, id, viewport: DEFAULT_VIEWPORT }])
  const output = h.views.attachOutput(id, root as unknown as HTMLElement, owner.signal)
  output.present(
    { ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) },
    presentation.signal,
  )
  return { doc, root, owner, presentation }
}

function mountWaylandOn(h: ViewHarness, doc: FakeDocument, id: string, output: string) {
  const host = doc.createElement('div')
  host.className = 'wayland-surface-host'
  h.views.registerMount(id, host as unknown as HTMLElement)
  h.engine.run([addWayland(id, SIZE, { output })])
  h.engine.frame.flush()
  return host
}

function mountTerminalOn(h: ViewHarness, doc: FakeDocument, id: string, output: string) {
  const mount = doc.createElement('div')
  h.views.registerMount(id, mount as unknown as HTMLElement)
  h.engine.run([addTerminal(id, { output })])
  h.engine.frame.flush()
  return mount
}

function createImeField(doc: FakeDocument): FakeElement {
  const ime = doc.createElement('textarea')
  ime.className = 'wos-ime-input'
  doc.body.append(ime)
  return ime
}

function trustedKey(
  target: FakeElement,
  init: FakeEventInit = {},
  type: 'keydown' | 'keyup' = 'keydown',
): FakeEvent {
  const event = new FakeEvent(type, { key: 'a', code: 'KeyA', ...init })
  target.dispatchEvent(Object.assign(event, { isTrusted: true }))
  return event
}

function trackedClient(
  targets: () => ReadonlySet<unknown>,
  ownsImeField: (windowId: string, target: EventTarget | null) => boolean = () => false,
) {
  const log = { downs: [] as string[], ups: [] as string[], blurs: 0 }
  const client: KeyboardClient = {
    acceptsInput: (target) => targets().has(target),
    ownsImeField,
    keyDown: (event) => {
      log.downs.push(event.code)
      return KeyForwardResult.Consumed
    },
    keyUp: (event) => {
      log.ups.push(event.code)
      return true
    },
    blur: () => {
      log.blurs++
    },
  }
  return { client, log }
}

describe('multi-desktop keyboard routing', () => {
  test('routes Wayland keys, shortcuts and blur on a secondary document when focused there', () => {
    const h = createViews()
    const side = attachSecondary(h)
    const wl = mountWaylandOn(h, side.doc, 'wl-side', SIDE)
    wl.focus()
    const { client, log } = trackedClient(() => new Set([wl]))
    h.client = client

    const down = trustedKey(wl, { key: 'x', code: 'KeyX' }, 'keydown')
    const up = trustedKey(wl, { key: 'x', code: 'KeyX' }, 'keyup')
    expect(down.defaultPrevented).toBe(true)
    expect(up.defaultPrevented).toBe(true)
    expect(log.downs).toEqual(['KeyX'])
    expect(log.ups).toEqual(['KeyX'])

    trustedKey(wl, { ...CHORD, key: ' ', code: 'Space' }, 'keydown')
    expect(h.engine.layoutOf(SIDE)).toBe(LayoutMode.Scrolling)
    expect(h.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Floating)

    side.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
    expect(log.blurs).toBe(1)

    side.presentation.abort()
    expect(log.blurs).toBe(2)
    h.abort.abort()
  })

  test('a late source blur or source presentation abort never releases the destination keys', () => {
    const h = createViews()
    const side = attachSecondary(h)
    const mainWl = mountWaylandOn(h, h.doc, 'wl-main', MAIN_OUTPUT)
    const sideWl = mountWaylandOn(h, side.doc, 'wl-side', SIDE)
    const { client, log } = trackedClient(() => new Set([mainWl, sideWl]))
    h.client = client

    // Focus is now on the secondary Wayland window.
    expect(h.engine.focusedId).toBe('wl-side')
    sideWl.focus()
    trustedKey(sideWl, { key: 'k', code: 'KeyK' }, 'keydown')
    expect(log.downs).toEqual(['KeyK'])

    // Late blur on the source (Main) document must not release destination's keys.
    h.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
    expect(log.blurs).toBe(0)

    // Switch focus back to Main; now a late blur or abort on Secondary must not blur Main.
    h.engine.run([{ kind: Cmd.Focus, id: 'wl-main' }])
    mainWl.focus()
    side.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
    side.presentation.abort()
    expect(log.blurs).toBe(0)

    h.abort.abort()
  })

  function setupSideWayland() {
    const h = createViews()
    const side = attachSecondary(h)
    h.mount(addTerminal('term-main'))
    const sideWl = mountWaylandOn(h, side.doc, 'wl-side', SIDE)
    const ime = createImeField(side.doc)
    let imeOwnedBy: string | null = 'wl-side'
    const { client, log } = trackedClient(
      () => new Set([sideWl, ime]),
      (windowId, target) => imeOwnedBy === windowId && target === (ime as unknown as EventTarget),
    )
    h.client = client
    return {
      h,
      side,
      sideWl,
      ime,
      log,
      setImeOwner: (owner: string | null) => {
        imeOwnedBy = owner
      },
    }
  }

  test('the lock covers secondary input and commands stay local to their document', () => {
    const { h, side, sideWl, log } = setupSideWayland()
    const lock = h.doc.createElement('div')
    h.doc.body.append(lock)
    const close = (doc: FakeDocument) =>
      h.views.executeCommand(doc as unknown as Document, WmShortcut.CloseFocused, 'wl-side')
    expect(close(h.doc)).toBe(false)
    h.views.setExclusiveInput(lock as unknown as HTMLElement)
    expect(log.blurs).toBe(1)
    expect(close(side.doc)).toBe(false)
    h.engine.run([{ kind: Cmd.Focus, id: 'term-main' }])
    sideWl.focus()
    trustedKey(sideWl, { ...CHORD, code: 'KeyQ', key: 'Q' })
    trustedKey(sideWl)
    sideWl.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse' }))
    expect(h.engine.focusedId).toBe('term-main')
    expect(log.downs).toEqual([])
    expect(h.log.closes).toEqual([])
    h.views.setExclusiveInput(null)
    trustedKey(sideWl)
    expect(h.engine.focusedId).toBe('wl-side')
    expect(close(side.doc)).toBe(true)
    expect(h.log.closes).toEqual(['wl-side'])
    side.owner.abort()
    h.abort.abort()
  })

  test('trusted first key reconciles focus for Wayland active host and sole matching IME field before shortcuts', () => {
    const { h, sideWl, ime, log } = setupSideWayland()

    // Logical focus sits on Main's terminal while Secondary's Wayland host stays activeElement.
    h.engine.run([{ kind: Cmd.Focus, id: 'term-main' }])
    sideWl.focus()
    expect(h.engine.focusedId).toBe('term-main')

    trustedKey(sideWl, { key: 'z', code: 'KeyZ' }, 'keydown')
    expect(h.engine.focusedId).toBe('wl-side')
    expect(log.downs).toEqual(['KeyZ'])

    // Return logical focus to Main's terminal while Secondary's sole IME field is activeElement.
    h.engine.run([{ kind: Cmd.Focus, id: 'term-main' }])
    ime.focus()
    expect(h.engine.focusedId).toBe('term-main')

    trustedKey(ime, { ...CHORD, key: 'Q', code: 'KeyQ' }, 'keydown')
    expect(h.engine.focusedId).toBe('wl-side')
    expect(h.log.closes).toEqual(['wl-side'])
    h.abort.abort()
  })

  const launcher: LayerEntry = {
    id: 'launcher',
    kind: LayerKind.Launcher,
    parentId: null,
    connectionGen: null,
    holdsFocus: true,
    dismissOnEscape: true,
    dismissOnOutside: true,
  }

  function openLauncher(h: ViewHarness) {
    h.engine.run([{ kind: Cmd.OpenLayer, layer: launcher }])
    expect(h.engine.focusedId).toBeNull()
  }

  function setupSideTerminal() {
    const { h, side } = setupSideWayland()
    const mount = mountTerminalOn(h, side.doc, 'term-side', SIDE)
    const add = (tag: string) => {
      const el = side.doc.createElement(tag)
      mount.append(el)
      return el
    }
    const canvas = add('canvas')
    const send = (type: string, init: FakeEventInit = {}, on = canvas) =>
      on.dispatchEvent(new FakeEvent(type, { pointerType: 'touch', ...init }))
    const standIn = add('textarea')
    standIn.setAttribute(STAND_IN, '')
    return { h, side, canvas, standIn, field: add('textarea'), send }
  }

  test('Escape on a secondary output dismisses only its own hosted layer', () => {
    const h = createViews()
    const side = attachSecondary(h)
    try {
      const field = side.doc.createElement('input')
      side.root.append(field)
      field.focus()
      openLauncher(h)
      const escape = () => trustedKey(field, { key: 'Escape', code: 'Escape' })
      expect(escape().defaultPrevented).toBe(false)
      expect(h.engine.layers).toEqual([launcher])
      h.views.registerLayerElement(
        launcher.id,
        field as unknown as HTMLElement,
        side.presentation.signal,
      )
      expect(escape().defaultPrevented).toBe(true)
      expect(h.engine.layers).toHaveLength(0)
    } finally {
      side.owner.abort()
      h.abort.abort()
    }
  })

  test('a secondary menu owns blank presses and body Escape only on its own desktop', () => {
    const h = createViews()
    const side = attachSecondary(h)
    const menu = side.doc.createElement('div')
    const button = side.doc.createElement('button')
    menu.append(button)
    side.doc.body.append(menu)
    const press = (target: FakeElement) => target.dispatchEvent(new FakeEvent('pointerdown'))
    const escape = (target: FakeElement) => trustedKey(target, { key: 'Escape', code: 'Escape' })
    try {
      h.views.registerLayerElement(
        launcher.id,
        menu as unknown as HTMLElement,
        side.presentation.signal,
      )
      openLauncher(h)
      press(button)
      press(h.root)
      expect(escape(h.doc.body).defaultPrevented).toBe(false)
      expect(h.engine.layers).toEqual([launcher])
      press(side.root)
      expect(h.engine.layers).toHaveLength(0)
      expect(h.log.dismissed.map(({ reason }) => reason)).toEqual([DismissReason.OutsidePress])
      openLauncher(h)
      side.doc.body.focus()
      expect(escape(side.doc.body).defaultPrevented).toBe(true)
      expect(h.engine.layers).toHaveLength(0)
      expect(h.log.dismissed.at(-1)?.reason).toBe(DismissReason.Escape)
      openLauncher(h)
      h.views.setExclusiveInput(h.root as unknown as HTMLElement)
      press(side.root)
      escape(side.doc.body)
      expect(h.engine.layers).toEqual([launcher])
      h.views.setExclusiveInput(null)
      side.presentation.abort()
      press(side.root)
      expect(h.engine.layers).toEqual([launcher])
    } finally {
      side.owner.abort()
      h.abort.abort()
    }
  })

  test('a secondary grab leaves outside presses to the compositor alone', () => {
    const h = createViews()
    const side = attachSecondary(h)
    const popup = { ...launcher, kind: LayerKind.PopupChain, id: 'popup', holdsFocus: false }
    const root = side.doc.createElement('div')
    side.doc.body.append(root)
    h.views.registerLayerElement(popup.id, root as unknown as HTMLElement, side.presentation.signal)
    try {
      h.engine.run([{ kind: Cmd.OpenLayer, layer: popup }])
      side.root.dispatchEvent(new FakeEvent('pointerdown'))
      expect(h.engine.layers).toEqual([popup])
      expect(h.log.dismissed).toHaveLength(0)
    } finally {
      side.owner.abort()
      h.abort.abort()
    }
  })

  test('only the view of a terminal here that takes over from its stand-in leaves the launcher open', () => {
    const { h, side, canvas, standIn, field, send } = setupSideTerminal()
    openLauncher(h)
    send('focusin', { relatedTarget: standIn }, field)
    expect(h.engine.layers).toEqual([launcher])
    h.engine.run([{ kind: Cmd.LayerEscape }])
    expect(h.engine.focusedId).toBe('term-side')

    const close = side.root.findFirst((el) => el.className.includes('wos-win-close'))!
    // `field` is the terminal's own, which gives the focus to its scrollbar or takes it back.
    for (const from of [null, side.root, close, field]) {
      openLauncher(h)
      send('focusin', { relatedTarget: from }, canvas)
      expect(h.engine.layers).toEqual([])
      expect(h.engine.focusedId).toBe('term-side')
    }
    h.abort.abort()
  })

  test('a finished tap on a terminal here closes the launcher without a focus change', () => {
    const { h, send } = setupSideTerminal()
    openLauncher(h)
    send('pointerdown', { buttons: 1 })
    send('pointermove', { buttons: 1, clientY: 5 })
    expect(h.engine.layers).toEqual([launcher])
    send('pointerup', { clientY: 5 })
    expect(h.engine.layers).toEqual([])
    expect(h.engine.focusedId).toBe('term-side')

    // Another layer closes, or opens, while the finger is down.
    const prompt = { ...launcher, id: 'prompt', kind: LayerKind.Confirm, holdsFocus: false }
    openLauncher(h)
    h.engine.run([{ kind: Cmd.OpenLayer, layer: prompt }])
    send('pointerdown', { buttons: 1 })
    h.engine.run([{ kind: Cmd.DismissLayer, id: 'prompt', reason: DismissReason.Owner }])
    send('pointerup')
    expect(h.engine.layers).toEqual([])
    send('pointerdown', { buttons: 1 })
    openLauncher(h)
    send('pointerup')
    expect(h.engine.layers).toEqual([])
    h.abort.abort()
  })

  test('a tap on a terminal here has one focus effect, whoever moves the focus', () => {
    const { h, field, send } = setupSideTerminal()
    const effects = () => [h.log.focusChanged.splice(0), h.log.focusRefreshed.splice(0)]
    const focus = () => send('focusin', { relatedTarget: field })
    const up = () => send('pointerup')
    // Ghostty moves the focus on its own, before the tap counts, after it or not at all.
    for (const steps of [[focus, up], [up, focus], [up]]) {
      openLauncher(h)
      effects()
      send('pointerdown', { buttons: 1 })
      for (const step of steps) step()
      expect(effects()).toEqual([['term-side'], []])
    }
    send('pointerdown', { buttons: 1 })
    up()
    expect(effects()).toEqual([[], []])
    h.abort.abort()
  })

  test('a scroll, a cancelled touch and a second finger on a terminal here pick nothing', () => {
    const { h, standIn, send } = setupSideTerminal()
    openLauncher(h)
    const unpicked = () => {
      expect(h.engine.layers).toEqual([launcher])
      // The touch is forgotten when the focus moves by itself later.
      send('focusin', { relatedTarget: standIn })
      expect(h.engine.layers).toEqual([launcher])
    }
    // Back where it began, a scroll is still one.
    send('pointerdown', { buttons: 1 })
    send('pointermove', { buttons: 1, clientY: 6 })
    send('pointermove', { buttons: 1 })
    send('pointerup')
    unpicked()

    send('pointerdown', { buttons: 1 })
    send('pointercancel')
    unpicked()
    send('pointerup')
    unpicked()

    send('pointerdown', { buttons: 1 })
    send('pointerdown', { buttons: 1, pointerId: 2, isPrimary: false })
    send('pointerup', { pointerId: 2, isPrimary: false })
    send('pointerup')
    unpicked()
    h.abort.abort()
  })

  test('a press on a window here closes the launcher of the main document', () => {
    const { h, sideWl } = setupSideWayland()
    openLauncher(h)
    sideWl.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 }))
    expect(h.engine.layers).toEqual([])
    expect(h.engine.focusedId).toBe('wl-side')
    h.abort.abort()
  })

  test('never reconciles focus for composition, outside editors, unowned/rejected IME fields, covered windows or blocked layers', () => {
    const { h, side, sideWl, ime, log, setImeOwner } = setupSideWayland()

    const focusMain = () => {
      h.engine.run([{ kind: Cmd.Focus, id: 'term-main' }])
      expect(h.engine.focusedId).toBe('term-main')
    }

    // Composition keys never reconcile focus.
    focusMain()
    ime.focus()
    trustedKey(ime, { isComposing: true })
    trustedKey(ime, { key: 'Process' })
    trustedKey(ime, { keyCode: 229 })
    expect(h.engine.focusedId).toBe('term-main')

    // Outside editor in the secondary document never reconciles focus.
    const outside = side.doc.createElement('textarea')
    side.doc.body.append(outside)
    outside.focus()
    trustedKey(outside)
    expect(h.engine.focusedId).toBe('term-main')

    // Client-rejected or unowned IME field never reconciles focus (no fallback DOM scraping).
    setImeOwner('other-wl')
    ime.focus()
    trustedKey(ime)
    expect(h.engine.focusedId).toBe('term-main')

    setImeOwner(null)
    ime.focus()
    trustedKey(ime)
    expect(h.engine.focusedId).toBe('term-main')
    setImeOwner('wl-side')

    // Disconnected IME field never reconciles focus.
    ime.remove()
    trustedKey(ime)
    expect(h.engine.focusedId).toBe('term-main')
    side.doc.body.append(ime)

    // Focus-holding layer blocks reconciliation.
    const modal: LayerEntry = {
      id: 'confirm',
      kind: LayerKind.Confirm,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: true,
      dismissOnOutside: false,
    }
    h.engine.run([{ kind: Cmd.OpenLayer, layer: modal }])
    sideWl.focus()
    trustedKey(sideWl)
    expect(h.engine.focusedId).toBeNull()
    h.engine.run([{ kind: Cmd.LayerEscape }])

    // Covered Wayland window cannot reconcile when another window is in front on that output.
    mountWaylandOn(h, side.doc, 'wl-front', SIDE)
    focusMain()
    sideWl.focus()
    trustedKey(sideWl)
    expect(h.engine.focusedId).toBe('term-main')
    expect(log.downs).toEqual([])
    h.abort.abort()
  })
})
