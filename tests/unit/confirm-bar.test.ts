import { expect, test } from 'bun:test'
import {
  ConfirmBar,
  ConfirmBusyError,
  summarizeHeldPaths,
  type ConfirmLayers,
} from '../../src/ui/confirm-bar'
import { DismissReason, LayerKind, WmCommandKind, WmEngine } from '../../src/wm'
import { ManualClock } from './wm/harness'

/** The modifier and composition flags a fake key event carries. */
interface KeyInit {
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly isComposing?: boolean
}

interface FakeNode {
  tagName: string
  className: string
  hidden: boolean
  textContent: string
  type?: string
  tabIndex: number
  dataset: Record<string, string>
  readonly attrs: Map<string, string>
  readonly children: FakeNode[]
  readonly listeners: Map<string, Array<(event: unknown) => void>>
  parent: FakeNode | null
  readonly ownerDocument: FakeDoc
  setAttribute(name: string, value: string): void
  append(...nodes: FakeNode[]): void
  insertBefore(node: FakeNode, before: FakeNode | null): void
  contains(node: FakeNode): boolean
  focus(): void
  replaceChildren(...nodes: FakeNode[]): void
  remove(): void
  addEventListener(
    type: string,
    fn: (event: unknown) => void,
    opts?: { signal?: AbortSignal },
  ): void
  click(): void
  /** Dispatches `keydown` at this node and bubbles it to its ancestors. */
  keyDown(key: string, init?: KeyInit): { defaultPrevented: boolean }
}

interface FakeDoc {
  activeElement: FakeNode | null
  body: FakeNode | null
  readonly documentElement: null
  readonly listeners: Map<string, Array<(event: unknown) => void>>
  createElement(tagName: string): FakeNode
  addEventListener(
    type: string,
    fn: (event: unknown) => void,
    opts?: { signal?: AbortSignal },
  ): void
  dispatchKey(
    key: string,
    init?: KeyInit,
  ): { defaultPrevented: boolean; propagationStopped: boolean }
}

/** `node` and its ancestors, nearest first. */
function ancestry(node: FakeNode): FakeNode[] {
  const chain: FakeNode[] = []
  for (let cur: FakeNode | null = node; cur; cur = cur.parent) chain.push(cur)
  return chain
}

function createFakeDom(): { readonly doc: FakeDoc; readonly root: FakeNode } {
  const docListeners = new Map<string, Array<(event: unknown) => void>>()
  const doc: FakeDoc = {
    activeElement: null,
    body: null,
    documentElement: null,
    listeners: docListeners,
    createElement(tagName: string): FakeNode {
      const node: FakeNode = {
        tagName: tagName.toUpperCase(),
        className: '',
        hidden: false,
        textContent: '',
        tabIndex: 0,
        dataset: {},
        attrs: new Map(),
        children: [],
        listeners: new Map(),
        parent: null,
        ownerDocument: doc,
        setAttribute(name, value) {
          this.attrs.set(name, value)
        },
        append(...nodes) {
          for (const child of nodes) {
            child.parent = this
            this.children.push(child)
          }
        },
        insertBefore(child, before) {
          const index = before ? this.children.indexOf(before) : -1
          child.parent = this
          if (index < 0) this.children.push(child)
          else this.children.splice(index, 0, child)
        },
        contains(other) {
          return ancestry(other).includes(node)
        },
        focus() {
          doc.activeElement = this
        },
        replaceChildren(...nodes) {
          this.children.length = 0
          this.append(...nodes)
        },
        remove() {
          if (!this.parent) return
          const idx = this.parent.children.indexOf(this)
          if (idx >= 0) this.parent.children.splice(idx, 1)
          this.parent = null
        },
        addEventListener(type, fn, opts) {
          const list = this.listeners.get(type) ?? []
          list.push(fn)
          this.listeners.set(type, list)
          opts?.signal?.addEventListener(
            'abort',
            () => {
              const cur = this.listeners.get(type)
              if (!cur) return
              const idx = cur.indexOf(fn)
              if (idx >= 0) cur.splice(idx, 1)
            },
            { once: true },
          )
        },
        click() {
          for (const fn of this.listeners.get('click') ?? []) fn({})
        },
        keyDown(key, init) {
          let defaultPrevented = false
          const ev = {
            ...init,
            key,
            target: this,
            preventDefault() {
              defaultPrevented = true
            },
          }
          for (const cur of ancestry(node)) {
            for (const fn of cur.listeners.get('keydown') ?? []) fn(ev)
          }
          return { defaultPrevented }
        },
      }
      return node
    },
    addEventListener(type, fn, opts) {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
      opts?.signal?.addEventListener(
        'abort',
        () => {
          const cur = docListeners.get(type)
          if (!cur) return
          const idx = cur.indexOf(fn)
          if (idx >= 0) cur.splice(idx, 1)
        },
        { once: true },
      )
    },
    dispatchKey(key, init) {
      let defaultPrevented = false
      let propagationStopped = false
      const ev = {
        ...init,
        key,
        target: doc.body,
        preventDefault() {
          defaultPrevented = true
        },
        stopPropagation() {
          propagationStopped = true
        },
      }
      for (const fn of docListeners.get('keydown') ?? []) fn(ev)
      return { defaultPrevented, propagationStopped }
    },
  }
  doc.body = doc.createElement('body')
  return { doc, root: doc.createElement('main') }
}

function confirmLayers(): { layers: ConfirmLayers; engine: WmEngine; bind(bar: ConfirmBar): void } {
  let target: ConfirmBar | null = null
  const engine = new WmEngine(
    {
      configure: () => {},
      focusChanged: () => {},
      focusRefreshed: () => {},
      closeRequested: () => {},
      layerDismissed: (layer) => target?.handleLayerDismissed(layer.id),
    },
    { clock: new ManualClock() },
  )
  const layers: ConfirmLayers = {
    open: (id) =>
      engine.run([
        {
          kind: WmCommandKind.OpenLayer,
          layer: {
            id,
            kind: LayerKind.Confirm,
            parentId: null,
            connectionGen: null,
            holdsFocus: false,
            dismissOnEscape: true,
            dismissOnOutside: false,
          },
        },
      ]),
    close: (id) =>
      engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }]),
  }
  return {
    layers,
    engine,
    bind: (bar) => {
      target = bar
    },
  }
}

test('ConfirmBar serializes requests, ignores global keys, cancels on Escape/abort, and confirms on click', async () => {
  const { doc, root } = createFakeDom()
  const wm = confirmLayers()
  const bar = new ConfirmBar(root as unknown as HTMLElement, wm.layers)
  wm.bind(bar)
  const barEl = root.children[0]!
  expect(barEl.attrs.get('role')).toBe('alertdialog')
  expect(barEl.hidden).toBe(true)

  // 1. Open confirmation -> Enter MUST NOT confirm or intercept!
  const first = bar.request({
    id: 'reset',
    title: 'Delete everything?',
    confirmLabel: 'Reset home',
    danger: true,
  })
  expect(barEl.hidden).toBe(false)
  expect(bar.activeId).toBe('reset')

  const enterEv = doc.dispatchKey('Enter')
  expect(enterEv).toEqual({ defaultPrevented: false, propagationStopped: false })
  expect(bar.activeId).toBe('reset')

  // Concurrent confirmation rejects with ConfirmBusyError (EBUSY).
  await expect(
    bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Clean' }),
  ).rejects.toBeInstanceOf(ConfirmBusyError)

  // The bar owns no key listeners: Escape reaches it as a layer dismissal from the WM.
  expect(doc.dispatchKey('Escape')).toEqual({ defaultPrevented: false, propagationStopped: false })
  expect(wm.engine.layers.map((layer) => layer.kind)).toEqual([LayerKind.Confirm])
  wm.engine.run([{ kind: WmCommandKind.LayerEscape }])
  expect(await first).toBe(false)
  expect(barEl.hidden).toBe(true)
  expect(wm.engine.layers).toEqual([])

  // 2. AbortSignal dismisses immediately and resolves false.
  const ac = new AbortController()
  const second = bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Discard' }, ac.signal)
  expect(barEl.hidden).toBe(false)
  ac.abort()
  expect(await second).toBe(false)
  expect(barEl.hidden).toBe(true)
  expect(wm.engine.layers).toEqual([])

  // 3. Explicit click on Confirm resolves true.
  const third = bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Reset' })
  const actions = barEl.children[1]!
  const confirmBtn = actions.children.find((btn) => btn.dataset.action === 'confirm')!
  confirmBtn.click()
  expect(await third).toBe(true)
  expect(barEl.hidden).toBe(true)
  expect(wm.engine.layers).toEqual([])

  // 4. summarizeHeldPaths bounds long lists cleanly.
  expect(summarizeHeldPaths(['/a', '/b'])).toBe('/a, /b')
  expect(summarizeHeldPaths(['/a', '/b', '/c', '/d', '/e'])).toBe('/a, /b, /c (+2 more)')

  bar.dispose()
})

/** A bar placed before the stage in `<main>`, as the shell builds it. */
function barBeforeStage() {
  const { doc, root } = createFakeDom()
  const stage = doc.createElement('div')
  root.append(stage)
  const wm = confirmLayers()
  const bar = new ConfirmBar(root as unknown as HTMLElement, wm.layers, undefined, stage as never)
  return { doc, root, stage, bar, barEl: root.children[0]! }
}

test('recovery banners take focus and run their keys; live banners leave focus alone', () => {
  const { doc, root, stage, bar, barEl } = barBeforeStage()
  expect(root.children[1]).toBe(stage)

  const runs: string[] = []
  bar.showBanner({
    id: 'busy',
    title: '/home/user is held by another tab',
    takeFocus: true,
    actions: [
      { id: 'retry', label: 'Retry', keys: ['r'], onClick: () => runs.push('retry') },
      { id: 'takeover', label: 'Take over', keys: ['t'], onClick: () => runs.push('takeover') },
    ],
  })
  expect(doc.activeElement).toBe(barEl)
  expect(barEl.keyDown('T').defaultPrevented).toBe(true)
  expect(barEl.keyDown('r').defaultPrevented).toBe(true)
  expect(barEl.keyDown('x').defaultPrevented).toBe(false)
  expect(runs).toEqual(['takeover', 'retry'])

  bar.showBanner({
    id: 'halted',
    title: 'System halted.',
    takeFocus: true,
    actions: [{ id: 'boot', label: 'Boot', keys: ['Enter'], onClick: () => runs.push('boot') }],
  })
  barEl.keyDown('Enter')
  expect(runs).toEqual(['takeover', 'retry', 'boot'])
  // Enter on the bar's own button is the button's native activation; it must not run twice.
  const button = barEl.children[1]!.children[0]!
  expect(button.keyDown('Enter').defaultPrevented).toBe(false)
  expect(runs).toEqual(['takeover', 'retry', 'boot'])

  // A browser can drop focus to <body> (another window closed): the banner takes focus back
  // and handles the key.
  doc.activeElement = doc.body
  expect(doc.dispatchKey('Enter').defaultPrevented).toBe(true)
  expect(doc.activeElement).toBe(barEl)
  expect(runs).toEqual(['takeover', 'retry', 'boot', 'boot'])

  bar.dismissBanner('halted')
  expect(barEl.hidden).toBe(true)
  expect(barEl.keyDown('Enter').defaultPrevented).toBe(false)
  expect(doc.dispatchKey('Enter').defaultPrevented).toBe(false)

  doc.activeElement = null
  bar.showBanner({
    id: 'release-workspace',
    title: 'Another tab requested /home/user.',
    actions: [{ id: 'release', label: 'Release workspace', onClick: () => runs.push('release') }],
  })
  expect(doc.activeElement).toBeNull()
  // A live banner never takes keys from the page.
  expect(doc.dispatchKey('Enter').defaultPrevented).toBe(false)
  bar.dispose()
})

test('recovery banner keys leave browser shortcuts and IME composition alone', () => {
  const { doc, bar, barEl } = barBeforeStage()
  const runs: string[] = []
  bar.showBanner({
    id: 'busy',
    title: '/home/user is held by another tab',
    takeFocus: true,
    actions: [
      { id: 'retry', label: 'Retry', keys: ['Enter', 'r'], onClick: () => runs.push('retry') },
      { id: 'takeover', label: 'Take over', keys: ['t'], onClick: () => runs.push('takeover') },
    ],
  })
  // Ctrl/Cmd+R reloads the tab and Ctrl/Cmd/Alt+T never takes the workspace over.
  expect(barEl.keyDown('r', { ctrlKey: true }).defaultPrevented).toBe(false)
  expect(barEl.keyDown('r', { metaKey: true }).defaultPrevented).toBe(false)
  expect(barEl.keyDown('t', { ctrlKey: true }).defaultPrevented).toBe(false)
  expect(barEl.keyDown('t', { altKey: true }).defaultPrevented).toBe(false)
  // Enter that confirms an IME composition is the input method's, not the banner's.
  expect(barEl.keyDown('Enter', { isComposing: true }).defaultPrevented).toBe(false)
  expect(barEl.keyDown('Process').defaultPrevented).toBe(false)
  expect(runs).toEqual([])

  // The same holds when focus fell to <body>, and the banner leaves focus where it was.
  doc.activeElement = doc.body
  expect(doc.dispatchKey('r', { metaKey: true }).defaultPrevented).toBe(false)
  expect(doc.dispatchKey('Enter', { isComposing: true }).defaultPrevented).toBe(false)
  expect(doc.activeElement).toBe(doc.body)
  expect(runs).toEqual([])

  // Shift stays a plain key, so an uppercase T still takes over.
  expect(barEl.keyDown('T').defaultPrevented).toBe(true)
  expect(runs).toEqual(['takeover'])
  bar.dispose()
})
