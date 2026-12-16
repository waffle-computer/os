import { expect, test } from 'bun:test'
import { ConfirmBar, ConfirmBusyError, summarizeHeldPaths } from '../../src/ui/confirm-bar'

interface FakeNode {
  tagName: string
  className: string
  hidden: boolean
  textContent: string
  type?: string
  dataset: Record<string, string>
  readonly attrs: Map<string, string>
  readonly children: FakeNode[]
  readonly listeners: Map<string, Array<(event: unknown) => void>>
  parent: FakeNode | null
  readonly ownerDocument: FakeDoc
  setAttribute(name: string, value: string): void
  append(...nodes: FakeNode[]): void
  replaceChildren(...nodes: FakeNode[]): void
  remove(): void
  addEventListener(
    type: string,
    fn: (event: unknown) => void,
    opts?: { signal?: AbortSignal },
  ): void
  click(): void
}

interface FakeDoc {
  readonly listeners: Map<string, Array<(event: unknown) => void>>
  createElement(tagName: string): FakeNode
  addEventListener(
    type: string,
    fn: (event: unknown) => void,
    opts?: { signal?: AbortSignal },
  ): void
  dispatchKey(key: string): { defaultPrevented: boolean; propagationStopped: boolean }
}

function createFakeDom(): { readonly doc: FakeDoc; readonly root: FakeNode } {
  const docListeners = new Map<string, Array<(event: unknown) => void>>()
  const doc: FakeDoc = {
    listeners: docListeners,
    createElement(tagName: string): FakeNode {
      const node: FakeNode = {
        tagName: tagName.toUpperCase(),
        className: '',
        hidden: false,
        textContent: '',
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
    dispatchKey(key: string) {
      let defaultPrevented = false
      let propagationStopped = false
      const ev = {
        key,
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
  return { doc, root: doc.createElement('main') }
}

test('ConfirmBar serializes requests, ignores global Enter, cancels on Escape/abort, and confirms on click', async () => {
  const { doc, root } = createFakeDom()
  const bar = new ConfirmBar(root as unknown as HTMLElement)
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

  // Escape cancels cleanly.
  const escEv = doc.dispatchKey('Escape')
  expect(escEv).toEqual({ defaultPrevented: true, propagationStopped: true })
  expect(await first).toBe(false)
  expect(barEl.hidden).toBe(true)

  // 2. AbortSignal dismisses immediately and resolves false.
  const ac = new AbortController()
  const second = bar.request({ id: 'clean', title: 'Clean?', confirmLabel: 'Discard' }, ac.signal)
  expect(barEl.hidden).toBe(false)
  ac.abort()
  expect(await second).toBe(false)
  expect(barEl.hidden).toBe(true)

  // 3. Explicit click on Confirm resolves true.
  const third = bar.request({ id: 'reset', title: 'Delete?', confirmLabel: 'Reset' })
  const actions = barEl.children[1]!
  const confirmBtn = actions.children.find((btn) => btn.dataset.action === 'confirm')!
  confirmBtn.click()
  expect(await third).toBe(true)
  expect(barEl.hidden).toBe(true)

  // 4. summarizeHeldPaths bounds long lists cleanly.
  expect(summarizeHeldPaths(['/a', '/b'])).toBe('/a, /b')
  expect(summarizeHeldPaths(['/a', '/b', '/c', '/d', '/e'])).toBe('/a, /b, /c (+2 more)')

  bar.dispose()
})
