import { beforeEach, describe, expect, test } from 'bun:test'
import { installPage } from './page-harness'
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

describe('a window behind another that closes and opens again between two frames of the page', () => {
  const page = installPage({ hasDesktop: true })
  const desktop = () => page().host.desktop!
  const both = [Id.Parent, Id.Other].map(String).toSorted()

  beforeEach(async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer), openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.SmallBuffer))
    desktop().draw()
    expect(desktop().mountedSurfaces()).toEqual(both)
  })

  test.each([
    ['its client took its buffer away', unmap(Id.Parent).concat(commit(Id.Parent))],
    ['its client made it anew with the same ids', hideWindow.concat(openWindow)],
  ])('is on the page after %s', async (_, reopen) => {
    await page().send(reopen)
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(draw(Id.Parent, Id.TinyBuffer))
    desktop().draw()
    expect(desktop().mountedSurfaces()).toEqual(both)
  })
})
