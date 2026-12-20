import { expect, test } from 'bun:test'
import { TouchKeys, type KeyTarget, type TouchKeysBuilder } from '../../src/ui/accessory'
import { defaultTouchKeys } from '../../src/ui/defaults'
import { LayerKind, type LayerKindValue, type WmFrame } from '../../src/wm'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

function createTouchKeysFixture() {
  const doc = new FakeDocument()
  const row = doc.createElement('div')
  const main = doc.createElement('main')
  doc.body.append(main)
  main.append(row)
  const owner = new AbortController()
  const state: { target?: KeyTarget } = {}
  const keys = new TouchKeys(
    row as unknown as HTMLElement,
    main as unknown as HTMLElement,
    () => state.target,
    owner.signal,
    (error) => {
      throw error
    },
  )
  return { doc, row, main, owner, state, keys }
}

function touchKeys(build: TouchKeysBuilder = defaultTouchKeys) {
  const { keys, row, owner, state } = createTouchKeysFixture()
  keys.mount(build)
  const render = (...kinds: LayerKindValue[]) => {
    const layers = kinds.map((kind) => ({ kind }))
    keys.render({ keysVisible: true, layers } as unknown as WmFrame, false)
  }
  const inUse = () => !row.hasAttribute('data-covered') && !row.inert
  return { keys, render, inUse, row, owner, state }
}

function client(armed: boolean, focus = () => {}) {
  const sent: string[] = []
  const keys = {
    controlArmed: armed,
    press: (code: string) => sent.push(code),
    toggleControl() {
      this.controlArmed = !this.controlArmed
    },
  }
  return { mount: {} as HTMLElement, focus, sent, keys }
}

test('the row gives way to the picker’s cards, and comes back with the app', () => {
  const { keys, render, inUse } = touchKeys()
  render()
  expect(inUse()).toBe(true)
  render(LayerKind.Overview)
  keys.cover(true)
  expect(inUse()).toBe(false)
  render()
  keys.cover(false)
  expect(inUse()).toBe(true)
})

test('a console opened over the picker has the row, whichever comes first', () => {
  const { keys, render, inUse } = touchKeys()
  keys.cover(true)
  render(LayerKind.Overview, LayerKind.ConsolePanel)
  expect(inUse()).toBe(true)
  // The cards are still moving under the console.
  keys.cover(false)
  keys.cover(true)
  expect(inUse()).toBe(true)
  render(LayerKind.Overview)
  expect(inUse()).toBe(false)
})

test('disposing touch keys retires their controls and leaves unrelated children alone', () => {
  const { row, owner, render, state } = touchKeys()
  const target = client(false)
  state.target = target
  render()
  const stale = row.querySelector('button')!
  const sibling = row.ownerDocument.createElement('button')
  row.append(sibling)
  stale.click()
  owner.abort()
  row.append(stale)
  stale.click()
  stale.remove()
  expect(target.sent).toEqual(['Escape'])
  expect(row.children).toHaveLength(1)
  expect(row.children[0]).toBe(sibling)
})

test('Ctrl reflects the current terminal on selection and on unselected latch changes', () => {
  const { row, keys, render, state } = touchKeys()
  const ctrl = row.findFirst((el) => el.textContent === 'Ctrl') as unknown as HTMLButtonElement
  const first = client(true)
  state.target = first
  render()
  expect(ctrl.ariaPressed).toBe('true')
  state.target = client(false)
  render(LayerKind.ConsolePanel)
  expect(ctrl.ariaPressed).toBe('false')
  ctrl.click()
  first.keys.toggleControl()
  keys.syncControl()
  expect(ctrl.ariaPressed).toBe('true')
  state.target = first
  render()
  expect(ctrl.ariaPressed).toBe('false')
})

test('a delayed press may not follow a focus change, cancellation or rebind', () => {
  let rebind!: () => void
  const { row, render, state } = touchKeys(({ slot, bind }) => {
    const button = slot.ownerDocument.createElement('button')
    slot.append(button)
    const release = bind.key(button, 'ArrowUp')
    expect(() => bind.control(button)).toThrow()
    rebind = () => {
      release()
      bind.key(button, 'Tab')
    }
    return { dispose() {} }
  })
  const button = row.querySelector('button')!
  const first = client(false)
  const next = client(false)
  state.target = first
  render()
  const down = () => button.dispatchEvent(new FakeEvent('pointerdown'))
  const click = () => {
    button.dispatchEvent(new FakeEvent('pointerup'))
    button.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  }
  expect(down()).toBe(false)
  state.target = next
  click()
  down()
  button.dispatchEvent(new FakeEvent('pointercancel'))
  click()
  down()
  rebind()
  click()
  expect(first.sent).toEqual([])
  expect(next.sent).toEqual([])
  down()
  click()
  expect(next.sent).toEqual(['Tab'])
})

test('a held gap takes space without typing into the previous client', () => {
  const { keys, row, render, state } = touchKeys()
  const target = client(false)
  state.target = target
  render()
  keys.render({ keysVisible: false, layers: [] } as unknown as WmFrame, true)
  expect(row.hidden).toBe(false)
  row.querySelector('button')!.click()
  expect(target.sent).toEqual([])
})

test('retirement during focus cancels delivery and disposes the part once', () => {
  let disposed = 0
  const { row, render, state, owner } = touchKeys(({ slot, bind }) => {
    const button = slot.ownerDocument.createElement('button')
    slot.append(button)
    bind.key(button, 'Enter')
    return {
      dispose() {
        disposed++
      },
    }
  })
  const target = client(false, () => owner.abort())
  state.target = target
  render()
  row.querySelector('button')!.click()
  expect(target.sent).toEqual([])
  expect(disposed).toBe(1)
  expect(row.children).toHaveLength(0)
})

test('a missing picture leaves no live row in a card and an attached picture is rejected', () => {
  const { row, keys } = touchKeys(({ slot }) => ({
    picture: () => slot,
    dispose() {},
  }))
  Object.assign(row, { offsetHeight: 50 })
  expect(() => keys.picture()).toThrow('separate element')
  expect(row.children).toHaveLength(1)
  const plain = touchKeys(() => ({ dispose() {} }))
  Object.assign(plain.row, { offsetHeight: 50 })
  expect(plain.keys.picture()).toBeNull()
})

test('a failed touch builder leaves no assigned controls when the presentation unwinds', () => {
  const doc = new FakeDocument()
  const main = doc.createElement('main')
  const row = doc.createElement('div')
  doc.body.append(main)
  main.append(row)
  const owner = new AbortController()
  const target = client(false)
  const keys = new TouchKeys(
    row as unknown as HTMLElement,
    main as unknown as HTMLElement,
    () => target,
    owner.signal,
    () => {},
  )
  const button = doc.createElement('button')
  const element = button as unknown as HTMLButtonElement
  expect(() =>
    keys.mount(({ slot, bind }) => {
      slot.append(element)
      bind.control(element)
      throw new Error('Early failure')
    }),
  ).toThrow('Early failure')
  owner.abort()
  expect(row.children).toHaveLength(0)
  expect(button.listenerCount('click')).toBe(0)
  expect(button.listenerCount('pointerdown')).toBe(0)
})

function overlap(firstId = 1, nextId = 7, mouseButton = 0) {
  const { row, render, state } = touchKeys(({ slot, bind }) => {
    const button = slot.ownerDocument.createElement('button')
    slot.append(button)
    bind.key(button, 'KeyD', { control: true })
    return { dispose() {} }
  })
  const button = row.querySelector('button')!
  const send = (type: string, pointerId: number, activation = mouseButton) =>
    button.dispatchEvent(
      new FakeEvent(type, {
        pointerId,
        pointerType: pointerId === 1 ? 'mouse' : 'touch',
        button: pointerId === 1 && type !== 'click' ? activation : 0,
        detail: 1,
      }),
    )
  const first = client(false)
  const next = client(false)
  state.target = first
  render()
  send('pointerdown', firstId)
  state.target = next
  render()
  send('pointerdown', nextId)
  return { button, first, next, send }
}

test('a stale mouse release cannot send Ctrl-D to the second shell or consume its touch', () => {
  const { first, next, send } = overlap()
  send('pointerup', 1)
  send('click', 1)
  expect(first.sent).toEqual([])
  expect(next.sent).toEqual([])
  send('pointerup', 7)
  send('click', 7)
  expect(next.sent).toEqual(['KeyD'])
})

test('a cancelled pointer leaves the other press active, including through a keyboard click', () => {
  const { button, next, send } = overlap()
  send('pointercancel', 1)
  button.click()
  send('pointerup', 7)
  send('click', 7)
  expect(next.sent).toEqual(['KeyD', 'KeyD'])
})

test('an anonymous click cannot choose between overlapping pointers', () => {
  const { button, next, send } = overlap()
  const anonymous = () => {
    const click = new FakeEvent('click', { detail: 1 })
    Reflect.deleteProperty(click, 'pointerId')
    button.dispatchEvent(click)
  }
  send('pointerup', 7)
  anonymous()
  send('pointerup', 1)
  anonymous()
  expect(next.sent).toEqual([])
  send('pointerdown', 10)
  send('pointerup', 10)
  anonymous()
  expect(next.sent).toEqual(['KeyD'])
})

test('ambiguous printable keys fail before taking ownership of the button', () => {
  const { render, state, row } = touchKeys(({ slot, bind }) => {
    const button = slot.ownerDocument.createElement('button')
    slot.append(button)
    expect(() => bind.key(button, 'F26')).toThrow()
    expect(() => bind.key(button, 'Slash')).toThrow()
    expect(() => bind.key(button, 'KeyQ')).toThrow()
    expect(() => bind.key(button, 'KeyQ', { text: 'ab' })).toThrow()
    bind.key(button, 'KeyQ', { text: 'a' })
    return { dispose() {} }
  })
  const target = client(false)
  state.target = target
  render()
  row.querySelector('button')!.click()
  expect(target.sent).toEqual(['KeyQ'])
})

test('a late click for the first release leaves the second release with its owner', () => {
  const { next, send } = overlap()
  send('pointerup', 1)
  send('pointerup', 7)
  send('click', 1)
  expect(next.sent).toEqual([])
  send('click', 7)
  expect(next.sent).toEqual(['KeyD'])
})

test('only a solitary touch can produce a compatibility mouse click', () => {
  const { button, next, send } = overlap()
  const touchUp = () =>
    button.dispatchEvent(new FakeEvent('pointerup', { pointerId: 7, pointerType: 'touch' }))
  const mouseClick = () =>
    button.dispatchEvent(new FakeEvent('click', { pointerId: 1, pointerType: 'mouse', detail: 1 }))
  send('pointercancel', 1)
  touchUp()
  mouseClick()
  expect(next.sent).toEqual([])
  send('click', 7)
  expect(next.sent).toEqual(['KeyD'])
  send('pointerdown', 7)
  touchUp()
  mouseClick()
  mouseClick()
  expect(next.sent).toEqual(['KeyD', 'KeyD'])
})

test('release outside a key and presentation disposal both retire document listeners', () => {
  const { row, owner, render, state } = touchKeys()
  state.target = client(false)
  render()
  const button = row.querySelector('button')!
  const body = row.ownerDocument.body
  button.dispatchEvent(new FakeEvent('pointerdown'))
  expect(body.listenerCount('pointerup')).toBe(1)
  body.dispatchEvent(new FakeEvent('pointerup'))
  expect(body.listenerCount('pointerup')).toBe(0)
  button.dispatchEvent(new FakeEvent('pointerdown'))
  owner.abort()
  expect(body.listenerCount('pointerup')).toBe(0)
  expect(body.listenerCount('pointercancel')).toBe(0)
})

test.each([0, 1, 2])(
  'a WebKit tap cannot claim a mouse release on the next shell (button %i)',
  (mouseButton) => {
    const { first, next, send } = overlap(7, 1, mouseButton)
    send('pointerup', 1)
    send('pointerup', 7)
    send('click', 1)
    send('click', 1)
    expect(first.sent).toEqual([])
    expect(next.sent).toEqual([])
    send('pointerdown', 1, 0)
    send('pointerup', 1, 0)
    send('click', 1)
    expect(next.sent.splice(0)).toEqual(['KeyD'])
    send('pointerdown', 9)
    send('pointerup', 9)
    send('click', 1)
    expect(next.sent).toEqual(['KeyD'])
  },
)

test('an intervening mouse press cannot redirect a delayed touch click after a switch', () => {
  const { first, next, send } = overlap(7, 1)
  send('pointerup', 7)
  send('pointerup', 1)
  send('click', 1)
  send('click', 7)
  expect(first.sent).toEqual([])
  expect(next.sent).toEqual([])
})

test('a non-activation button never arms a mouse click', () => {
  const { next, send } = overlap(7, 1, 1)
  send('pointercancel', 7)
  send('pointerup', 1)
  send('click', 1)
  expect(next.sent).toEqual([])
})

test('the next mouse press cannot adopt a touch that finished before the switch', () => {
  const { row, render, state } = touchKeys()
  const key = row.findFirst((node) => node.textContent === 'Ctrl-D')!
  const touch = { pointerType: 'touch', pointerId: 7 }
  const mouse = { pointerType: 'mouse', pointerId: 1, detail: 1 }
  state.target = client(false)
  render()
  key.dispatchEvent(new FakeEvent('pointerdown', touch))
  key.dispatchEvent(new FakeEvent('pointerup', touch))
  const second = client(false)
  state.target = second
  render()
  key.dispatchEvent(new FakeEvent('pointerdown', mouse))
  key.dispatchEvent(new FakeEvent('pointerup', mouse))
  key.dispatchEvent(new FakeEvent('click', mouse))
  key.dispatchEvent(new FakeEvent('click', mouse))
  expect(second.sent).toEqual([])
  key.dispatchEvent(new FakeEvent('pointerdown', mouse))
  key.dispatchEvent(new FakeEvent('pointerup', mouse))
  key.dispatchEvent(new FakeEvent('click', mouse))
  expect(second.sent).toEqual(['KeyD'])
})

test('a second touch on a different shell cannot inherit a pending compatibility click', () => {
  const { row, render, state } = touchKeys()
  const end = row.findFirst((node) => node.textContent === 'Ctrl-D')!
  const tap = (pointerId: number) => {
    const pointer = { pointerType: 'touch', pointerId }
    end.dispatchEvent(new FakeEvent('pointerdown', pointer))
    end.dispatchEvent(new FakeEvent('pointerup', pointer))
  }
  const second = client(false)
  state.target = client(false)
  render()
  tap(2)
  state.target = second
  render()
  tap(3)
  end.dispatchEvent(new FakeEvent('click', { detail: 1, pointerType: 'mouse', pointerId: 1 }))
  expect(second.sent).toEqual([])
  end.dispatchEvent(new FakeEvent('click', { detail: 1, pointerType: 'touch', pointerId: 3 }))
  expect(second.sent).toEqual(['KeyD'])
})

test('a rejected tap after mouse cancellation leaves the next primary click intact', () => {
  const { first, next, send } = overlap(7, 1)
  send('pointercancel', 1)
  send('pointerup', 7)
  send('click', 1)
  expect(first.sent).toEqual([])
  expect(next.sent).toEqual([])
  send('pointerdown', 1)
  send('pointerup', 1)
  send('click', 1)
  expect(next.sent).toEqual(['KeyD'])
})

test('rebinding a key during focus cancels only the retired activation', () => {
  let replace!: () => void
  const { row, render, state, owner } = touchKeys(({ slot, bind }) => {
    const button = slot.ownerDocument.createElement('button')
    slot.append(button)
    const release = bind.key(button, 'KeyD', { control: true })
    replace = () => {
      release()
      bind.key(button, 'Tab')
      release()
    }
    return { dispose() {} }
  })
  const target = client(false, () => replace())
  state.target = target
  render()
  const button = row.querySelector('button')!
  button.click()
  expect(target.sent).toEqual([])
  replace = () => {}
  button.click()
  expect(target.sent).toEqual(['Tab'])
  button.dispatchEvent(new FakeEvent('pointerdown'))
  owner.abort()
  for (const type of ['pointerdown', 'click', 'mousedown'])
    expect(button.listenerCount(type)).toBe(0)
  for (const type of ['pointerup', 'pointercancel'])
    expect(row.ownerDocument.body.listenerCount(type)).toBe(0)
})

test('a terminal in another document cannot enable the opener touch row', () => {
  const { row, keys } = touchKeys()
  const windows = new Map([['one', { output: 'child' }]])
  const frame = { keysVisible: true, layers: [], focusedId: 'one', windows }
  keys.render(frame as unknown as WmFrame, false)
  expect(row.hidden).toBe(true)
  windows.set('one', { output: 'main' })
  keys.render(frame as unknown as WmFrame, false)
  expect(row.hidden).toBe(false)
})

test('a replacement console grant rejects delayed keys and Ctrl on the same mount', () => {
  const { row, render, state, owner } = touchKeys()
  const target = client(false)
  const replace = () => {
    state.target = { ...target, grant: { id: 'console' } }
    render()
  }
  replace()
  const key = row.querySelector('button')!
  const ctrl = row.findFirst((el) => el.textContent === 'Ctrl')!
  for (const button of [key, ctrl]) {
    button.dispatchEvent(new FakeEvent('pointerdown'))
    replace()
    button.dispatchEvent(new FakeEvent('pointerup'))
    button.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  }
  expect(target.sent).toBeEmpty()
  expect(target.keys.controlArmed).toBe(false)
  key.click()
  expect(target.sent).toEqual(['Escape'])
  owner.abort()
})

function deferredTouchKeys(coarseInitial = false) {
  const fixture = createTouchKeysFixture()
  let coarse = coarseInitial
  const mediaListeners = new Set<() => void>()
  Object.assign(fixture.doc.defaultView, {
    matchMedia: (query: string) => ({
      get matches() {
        return query.includes('coarse') && coarse
      },
      addEventListener: (_type: string, fn: () => void, options?: { signal?: AbortSignal }) => {
        if (options?.signal?.aborted) return
        mediaListeners.add(fn)
        options?.signal?.addEventListener('abort', () => mediaListeners.delete(fn), { once: true })
      },
    }),
  })
  return {
    ...fixture,
    mediaListeners,
    setCoarse(next: boolean) {
      coarse = next
      for (const listener of Array.from(mediaListeners)) listener()
    },
  }
}

test('deferred touch keys stay unmounted on fine pointer and mount on coarse media change', () => {
  const { keys, row, main, owner, state, mediaListeners, setCoarse } = deferredTouchKeys(false)
  keys.mount(defaultTouchKeys, { defer: true })
  expect(row.children).toHaveLength(0)
  expect(mediaListeners.size).toBe(1)
  expect(main.listenerCount('pointerdown')).toBe(1)

  const target = client(true)
  state.target = target
  keys.render({ keysVisible: true, layers: [] } as unknown as WmFrame, false)
  expect(row.children).toHaveLength(0)

  setCoarse(true)
  expect(row.children).toHaveLength(1)
  expect(mediaListeners.size).toBe(0)
  expect(main.listenerCount('pointerdown')).toBe(0)
  const ctrl = row.findFirst((el) => el.textContent === 'Ctrl') as unknown as HTMLButtonElement
  expect(ctrl.ariaPressed).toBe('true')
  row.querySelector('button')!.click()
  expect(target.sent).toEqual(['Escape'])
  owner.abort()
})

test('deferred touch keys mount on touch pointerdown and clean up if aborted while deferred', () => {
  const first = deferredTouchKeys(false)
  first.keys.mount(defaultTouchKeys, { defer: true })
  first.main.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse' }))
  expect(first.row.children).toHaveLength(0)
  first.main.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
  expect(first.row.children).toHaveLength(1)
  expect(first.main.listenerCount('pointerdown')).toBe(0)
  expect(first.mediaListeners.size).toBe(0)
  first.owner.abort()

  const second = deferredTouchKeys(false)
  second.keys.mount(defaultTouchKeys, { defer: true })
  second.owner.abort()
  expect(second.main.listenerCount('pointerdown')).toBe(0)
  expect(second.mediaListeners.size).toBe(0)
  expect(second.row.children).toHaveLength(0)

  const custom = deferredTouchKeys(false)
  let built = 0
  custom.keys.mount(({ slot }) => {
    built++
    const button = slot.ownerDocument.createElement('button')
    slot.append(button)
    return { dispose: () => button.remove() }
  })
  expect(built).toBe(1)
  expect(custom.row.querySelector('button')).not.toBeNull()
  custom.owner.abort()
})

function countButtons(root: ReturnType<FakeDocument['createElement']>): number {
  let count = 0
  root.findFirst((el) => {
    if (el.tagName === 'BUTTON') count++
    return false
  })
  return count
}

for (const wake of ['touch pointerdown', 'coarse media change'] as const) {
  test(`deferred touch wake via ${wake} after reattachment mounts 9 buttons on current row only`, () => {
    const first = deferredTouchKeys(false)
    const { doc, main, mediaListeners, setCoarse } = first
    first.keys.mount(defaultTouchKeys, { defer: true })
    expect(main.listenerCount('pointerdown')).toBe(1)
    expect(mediaListeners.size).toBe(1)

    // Retire the first presentation before any coarse wake and attach a replacement row.
    first.owner.abort()
    expect(main.listenerCount('pointerdown')).toBe(0)
    expect(mediaListeners.size).toBe(0)

    const nextRow = doc.createElement('div')
    main.append(nextRow)
    const secondOwner = new AbortController()
    const target = client(false)
    const secondKeys = new TouchKeys(
      nextRow as unknown as HTMLElement,
      main as unknown as HTMLElement,
      () => target,
      secondOwner.signal,
      (error) => {
        throw error
      },
    )
    secondKeys.mount(defaultTouchKeys, { defer: true })
    secondKeys.render({ keysVisible: true, layers: [] } as unknown as WmFrame, false)
    expect(main.listenerCount('pointerdown')).toBe(1)
    expect(mediaListeners.size).toBe(1)

    if (wake === 'touch pointerdown') {
      main.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    } else {
      setCoarse(true)
    }

    expect(countButtons(first.row)).toBe(0)
    expect(countButtons(nextRow)).toBe(9)
    expect(main.listenerCount('pointerdown')).toBe(0)
    expect(mediaListeners.size).toBe(0)

    nextRow.querySelector('button')!.click()
    expect(target.sent).toEqual(['Escape'])
    secondOwner.abort()
  })
}
