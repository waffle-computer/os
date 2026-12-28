import { expect, test, type Locator } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { chooseLayout, task } from '../e2e/desktop-controls'
import { expectNoDrag, hint, take } from '../e2e/drag'
import { screenshotCanvas } from '../e2e/screenshot'

const HIGH_RANK = 8192
const level = (target: Locator) => target.evaluate((el) => Number(getComputedStyle(el).zIndex))

// Supply the top rank of a large output without mounting thousands of clients.
// Thumbnails take the same rank but live outside the window manager.
async function highRank(target: Locator) {
  await target.evaluate((el, rank) => {
    el.style.zIndex = String(rank)
    el.closest<HTMLElement>('.wos-wm')?.style.setProperty('--wos-window-top', String(rank))
  }, HIGH_RANK)
}

async function box(target: Locator) {
  const rect = await target.boundingBox()
  if (!rect) throw new Error(`Missing box for ${target}`)
  return rect
}

async function expectHit(target: Locator, x: number, y: number) {
  const hit = await target.evaluate(
    (el, at) => el.contains(document.elementFromPoint(at.x, at.y)),
    { x, y },
  )
  expect(hit, `${target} should receive input at (${x}, ${y})`).toBe(true)
}

// The hint and workspace title pass pointer events through. Read the final composite
// at both exposed and overlapping points without removing either participant.
async function painted(target: Locator, color: string, x: number, ...rows: number[]) {
  await using canvas = await screenshotCanvas(target.page())
  return await canvas.evaluate(
    (ctx, { color, x, rows }) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      const expected = ctx.getImageData(0, 0, 1, 1).data
      return rows.map((y) =>
        ctx.getImageData(x, y, 1, 1).data.every((v, i) => Math.abs(v - expected[i]!) <= 2),
      )
    },
    { color, x, rows },
  )
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible()
})

test('floating snap preview crosses the full-size window without intercepting the drag', async ({
  page,
}) => {
  const frame = page.locator('.wos-terminal-window')
  const { width, height } = await box(frame)
  await take(page, (await frame.getAttribute('data-window-id'))!)
  await page.mouse.move(2, 300)
  const mark = hint(page)
  await expect(mark).toHaveCSS('opacity', '1')
  const snap = await box(mark)
  const x = snap.x + snap.width - 1
  const y = snap.y + snap.height * 0.75
  expect(await box(frame)).toMatchObject({ width, height })
  await expectHit(frame, x, y)
  const ink = await mark.evaluate((el) => getComputedStyle(el).borderRightColor)
  expect(await painted(mark, ink, x, y)).toEqual([true])
  await page.mouse.up()
  await expectNoDrag(page)
  await expect.poll(() => box(frame)).toEqual(snap)
})

for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
  test(`${layout} shows the drop edge behind the held window and completes the move`, async ({
    page,
  }) => {
    await task(page, 'Editor').click()
    await chooseLayout(page, layout)
    const editor = page.locator('.wos-win[data-app-id="Editor"]')
    const frame = page.locator('.wos-terminal-window')
    if (layout === LayoutMode.Tiling) await highRank(editor)
    const destination = await box(editor)
    const x = destination.x + destination.width - 100
    const y = destination.y + destination.height / 2
    await take(page, (await frame.getAttribute('data-window-id'))!)
    await page.mouse.move(x, y)
    const mark = hint(page)
    await expect(mark).toHaveCSS('opacity', '1')
    const edge = await box(mark)
    const right = edge.x + edge.width - 1
    await expect(editor).toBeVisible()
    expect(await level(mark)).toBeGreaterThan(await level(editor))
    await expectHit(frame, x, y + 80)
    await expectHit(frame, right, y + 80)
    const ink = await mark.evaluate((el) => getComputedStyle(el).borderRightColor)
    expect(await painted(mark, ink, right, edge.y + 60, y + 80)).toEqual([true, false])
    await page.mouse.up()
    await expectNoDrag(page)
    await expect.poll(async () => (await box(frame)).x > (await box(editor)).x).toBe(true)
  })
}

test('a workspace title paints above a high-ranked thumbnail while the tile receives the drop', async ({
  page,
}) => {
  await page.getByRole('button', { name: 'All workspaces' }).click()
  const overview = page.getByRole('dialog', { name: 'Workspaces' })
  const title = overview.getByRole('button', { name: 'Desktop 2', exact: true })
  const tile = overview.getByRole('button', { name: 'Open Desktop 1' }).getByText('Terminal')
  await highRank(tile)
  const target = await box(tile)
  await title.hover()
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2)
  await expect(title).toHaveAttribute('data-held', 'true')
  const grip = await box(title)
  const x = grip.x + 6
  const y = grip.y + grip.height / 2
  await expectHit(tile, x, y)
  const background = await title.evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(await painted(title, background, x, y)).toEqual([true])
  await page.mouse.up()
  await expect(overview.getByRole('button', { name: 'Open Desktop 2' })).toContainText('Terminal')
})

// Stop the first landing at its starting position before the browser paints it.
// The second pickup can then take as long as necessary, even on a busy machine.
async function pauseLanding(target: Locator) {
  await target.evaluate((el) => {
    const observer = new MutationObserver(() => {
      if (!el.classList.contains('is-landing')) return
      observer.disconnect()
      const [animation] = el.getAnimations()
      animation!.pause()
      animation!.currentTime = 0
    })
    observer.observe(el, { attributes: true, attributeFilter: ['class'] })
  })
}

test.describe('successive drags', () => {
  test.use({ reducedMotion: 'no-preference' })
  test('an earlier window in DOM order rises above a window still landing', async ({ page }) => {
    await task(page, 'Editor').click()
    const editor = page.locator('.wos-win[data-app-id="Editor"]')
    const terminal = page.locator('.wos-terminal-window')
    await take(page, (await editor.getAttribute('data-window-id'))!)
    await page.mouse.move(2, 330)
    await expect(hint(page)).toBeVisible()
    await pauseLanding(editor)
    await page.mouse.up()
    await expect(editor).toHaveClass(/is-landing/)
    const overlap = { x: 150, y: 430 }
    await expectHit(editor, overlap.x, overlap.y)
    await take(page, (await terminal.getAttribute('data-window-id'))!)
    await page.mouse.move(overlap.x, overlap.y - 100)
    const stack = () =>
      page.evaluate(
        ({ x, y }) =>
          document
            .elementsFromPoint(x, y)
            .filter((el) => el.matches('.wos-win'))
            .map((el) => el.getAttribute('data-app-id')),
        overlap,
      )
    await expect.poll(stack).toEqual(['Terminal', 'Editor'])
    await expect(editor).toHaveClass(/is-landing/)
    await editor.evaluate((el) => el.getAnimations()[0]!.finish())
    await page.mouse.up()
    await expectNoDrag(page)
  })
})

test.describe('phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  test('a held card rises above the picker and returns beneath its tap target', async ({
    page,
  }) => {
    await task(page, 'Editor').tap()
    await task(page, 'App overview').tap()
    const glass = page.getByRole('group', { name: 'Open windows' })
    const card = glass.getByRole('button', { name: 'Editor', exact: true })
    const editor = page.locator('.wos-win[data-app-id="Editor"]')
    await expect(card).toBeFocused()
    const picker = await level(glass)
    expect(await level(editor)).toBeLessThan(picker)
    await card.hover()
    await page.mouse.down()
    await expect.poll(() => level(editor)).toBeGreaterThan(picker)
    await page.mouse.up()
    await expect.poll(() => level(editor)).toBeLessThan(picker)
    await card.tap()
    await expect(glass).toBeHidden()
    await expect(editor).toBeVisible()
  })
})
