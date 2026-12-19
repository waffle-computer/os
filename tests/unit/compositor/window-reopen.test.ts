import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { MAIN_OUTPUT, WmViews } from '../../../src/wm'
import { FakeDocument, type FakeElement } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'
import { installPage, type Page } from './page-harness'
import {
  ackConfigure,
  commit,
  draw,
  hideWindow,
  Id,
  openOther,
  openWindow,
  unmap,
} from './worker-client'

/** The window manager's own view of the page's windows, which draws them when it is told to. */
class Windows {
  readonly #root: FakeElement

  constructor(
    readonly page: Page,
    signal: AbortSignal,
  ) {
    const document: unknown = Reflect.get(globalThis, 'document')
    if (!(document instanceof FakeDocument)) throw new Error('no page to draw windows on')
    this.#root = document.createElement('div')
    document.body.append(this.#root)
    const views = new WmViews({
      engine: page.host.engine,
      clock: new ManualClock(),
      client: () => null,
      onNewTerminal: () => {},
      onToggleConsole: () => {},
      onToggleOverview: () => false,
      onLayoutApplied: () => {},
      onWindowHeld: () => {},
      platform: 'linux',
      now: () => 0,
    })
    page.host.windows.views = views
    const output = views.attachOutput(MAIN_OUTPUT, this.#root as unknown as HTMLElement, signal)
    const footer = { height: () => 0, picture: () => null, cover: () => {} }
    output.present({ footer }, signal)
  }

  draw(): void {
    this.page.host.engine.frame.flush()
  }

  /** The surfaces whose windows are on the page. */
  shown(): string[] {
    const surfaces: string[] = []
    this.#root.findFirst((element) => {
      const { surface } = element.dataset
      if (surface !== undefined && element.tagName !== 'CANVAS') surfaces.push(surface)
      return false
    })
    return surfaces.toSorted()
  }
}

describe('a window behind another that closes and opens again between two frames of the page', () => {
  const page = installPage()
  const both = [Id.Parent, Id.Other].map(String).toSorted()
  let windows: Windows
  let abort: AbortController

  afterEach(() => abort.abort())

  beforeEach(async () => {
    abort = new AbortController()
    windows = new Windows(page(), abort.signal)
    await page().send(draw(Id.Parent, Id.WideBuffer), openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.SmallBuffer))
    windows.draw()
    expect(windows.shown()).toEqual(both)
  })

  test.each([
    ['its client took its buffer away', unmap(Id.Parent).concat(commit(Id.Parent))],
    ['its client made it anew with the same ids', hideWindow.concat(openWindow)],
  ])('is on the page after %s', async (_, reopen) => {
    await page().send(reopen)
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(draw(Id.Parent, Id.TinyBuffer))
    windows.draw()
    expect(windows.shown()).toEqual(both)
  })
})
