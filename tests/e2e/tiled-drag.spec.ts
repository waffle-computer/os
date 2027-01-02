import { expect, type Locator, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode, type WindowRect } from '../../src/wm'
import {
  announcement,
  expectRect,
  FIRST_TERMINAL,
  openDesktop,
  openTerminalWindow,
  rectOf,
  setLayout,
} from './desktop'
import { expectNoDrag, hint, outline, take } from './drag'
import { snapshot } from './phone'
import { clientSize, expectClientFills, openClient } from './resizable-window'
import { test } from './workspace'

const GAP = LayoutConst.DesktopGapPx

async function expectMark(mark: Locator, { x, y, width, height }: WindowRect): Promise<void> {
  await expect
    .poll(async () => {
      const box = (await mark.boundingBox())!
      // It slides there, to within a pixel: a half tile may end between two.
      return [box.x - x, box.y - y, box.width - width, box.height - height].every(
        (off) => Math.abs(off) < 1,
      )
    })
    .toBe(true)
}

/** The left half of a tile, next to the gap that a window there would leave. */
function leftHalf({ x, y, width, height }: WindowRect): WindowRect {
  return { x, y, width: Math.round((width - GAP) / 2), height }
}

/** Every size the client has drawn itself at since then. */
function watchClient(page: Page) {
  return page.locator('.wayland-canvas').evaluateHandle((canvas) => {
    const sizes: string[] = []
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect
      sizes.push(`${Math.round(width)}x${Math.round(height)}`)
    })
    observer.observe(canvas)
    return sizes
  })
}

const named = ({ width, height }: { width: number; height: number }) => `${width}x${height}`

test('Tiling: a drop splits a tile, trades places with it or takes half the desktop', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  const client = await openClient(page)
  await setLayout(page, desktop, LayoutMode.Tiling)
  await expectClientFills(page, client)
  const ids = [FIRST_TERMINAL, second, client]
  const rects = async () => Object.fromEntries(await Promise.all(ids.map(rectEntry)))
  const rectEntry = async (id: string) => [id, await rectOf(page, id)] as const
  const sizes = await watchClient(page)
  await expect.poll(() => sizes.jsonValue()).toHaveLength(1)

  /** Takes the client to `to`, where the hint marks `mark`, and lets go. */
  const drag = async (to: { x: number; y: number }, mark: WindowRect, swaps = false) => {
    const before = await rects()
    const drawn = named(await clientSize(page))
    const { length } = await sizes.jsonValue()
    await take(page, client)
    await page.mouse.move(to.x, to.y, { steps: 8 })
    await expectMark(hint(page), mark)
    await expectMark(outline(page), before[client]!)
    if (swaps) await expect(outline(page)).toHaveClass(/is-trading/)
    else await expect(outline(page)).not.toHaveClass(/is-trading/)
    // Until it is let go, no other window has moved and the client keeps its size.
    await expectRect(page, FIRST_TERMINAL, before[FIRST_TERMINAL]!)
    await expectRect(page, second, before[second]!)
    expect(await sizes.jsonValue()).toHaveLength(length)
    await page.mouse.up()
    await expectNoDrag(page)
    await expectClientFills(page, client)
    const now = named(await clientSize(page))
    const drew = (await sizes.jsonValue()).slice(length)
    expect(drew).toEqual(now === drawn ? [] : [now])
    expect((await snapshot(page)).focusedId).toBe(client)
  }

  const first = await rectOf(page, FIRST_TERMINAL)
  await drag({ x: first.x + 60, y: first.y + first.height / 2 }, leftHalf(first))
  await expect(announcement(page)).toHaveText(/ left of /)
  const split = await rects()
  const [taken, left] = [split[client]!, split[FIRST_TERMINAL]!]
  expect(taken).toMatchObject({ x: first.x, y: first.y, height: left.height })
  expect(left).toMatchObject({ x: taken.x + taken.width + GAP, y: first.y })
  expect(Math.abs(taken.width - left.width)).toBeLessThanOrEqual(1)

  const other = split[second]!
  await drag({ x: other.x + other.width / 2, y: other.y + other.height / 2 }, other, true)
  await expect(announcement(page)).toHaveText(/ swapped with /)
  expect(await rects()).toEqual({ ...split, [client]: other, [second]: split[client] })

  const stage = (await page.locator('#desktop-stage').boundingBox())!
  const pad = LayoutConst.DesktopPaddingPx
  const half = leftHalf({
    x: stage.x + pad,
    y: stage.y + pad,
    width: stage.width - 2 * pad,
    height: stage.height - 2 * pad,
  })
  await drag({ x: stage.x + 4, y: stage.y + stage.height / 2 }, half)
  await expect(announcement(page)).toHaveText(/, left half$/)
  await expectRect(page, client, half)
})

test('Tiling: its own place takes a window back, and nothing is said', async ({ page }) => {
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  await setLayout(page, desktop, LayoutMode.Tiling)
  const before = [await rectOf(page, FIRST_TERMINAL), await rectOf(page, second)]
  const { x, y, width, height } = before[0]!
  const from = await take(page, second)
  await page.mouse.move(x + width / 2, y + height / 2, { steps: 6 })
  await expect(hint(page)).toBeVisible()
  await page.mouse.move(from.x + 40, from.y + 80, { steps: 6 })
  await expect(hint(page)).toHaveCount(0)
  await page.mouse.up()
  await expectNoDrag(page)
  expect([await rectOf(page, FIRST_TERMINAL), await rectOf(page, second)]).toEqual(before)
  await expect(announcement(page)).toHaveText('')
})
