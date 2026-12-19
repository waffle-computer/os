import { expect, test, type Page } from '@playwright/test'
import { navigate } from './navigation'

const Mode = { Animated: 'Custom phone', Instant: 'Instant phone' } as const
const CHOOSER = 'Choose an app'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const deck = (page: Page) => page.getByRole('group', { name: 'Open windows' })
const requests = (page: Page) => page.getByLabel('Chooser requests')

async function open(page: Page, mode: (typeof Mode)[keyof typeof Mode], more = false) {
  if (more) await button(page, 'More windows').click()
  await button(page, mode).click()
  await button(page, 'Picker').click()
  await expect(button(page, 'Tools')).toBeFocused()
  await expect(button(page, 'Tools')).toHaveText('Pick Tools')
  const box = (await deck(page).boundingBox())!
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await expect
    .poll(async () => (await button(page, 'Tools').boundingBox())!.x - box.x)
    .toBeCloseTo(38, 2)
  return { box, middle }
}

async function focusChooser(page: Page) {
  const target = button(page, CHOOSER)
  await page.keyboard.press('Tab')
  await expect(target).toBeFocused()
  const box = (await deck(page).boundingBox())!
  await expect.poll(async () => (await target.boundingBox())!.x - box.x).toBeCloseTo(38, 2)
  return target
}

async function checkOverlap(page: Page, url: string, gap: number, expectedGap: number) {
  await navigate(page, url + '?gapPx=' + gap)
  const client = (await page.getByRole('article').filter({ hasText: 'Tools' }).elementHandle())!
  const { middle } = await open(page, Mode.Instant)
  const focused = button(page, 'Tools')
  const box = (await focused.boundingBox())!
  const next = (await button(page, CHOOSER).boundingBox())!
  const exposed = await focused.evaluate(
    (el, point) => el.contains(el.ownerDocument.elementFromPoint(point.x, point.y)),
    middle,
  )
  const visible = await client.isVisible()
  await page.touchscreen.tap(middle.x, middle.y)
  expect({ visible, exposed, requests: await requests(page).textContent() }).toEqual({
    visible: true,
    exposed: true,
    requests: '0',
  })
  expect(next.x - box.x - box.width).toBeCloseTo(expectedGap, 1)
  await expect(page.getByLabel('Selected window')).toHaveText('Tools')
}

function geometryCases() {
  for (const [name, side] of [
    ['Notes', -1],
    ['Mail', 1],
  ] as const) {
    test(`the exposed edge selects ${name} and the 12 px gap belongs to the glass`, async ({
      page,
    }) => {
      const { box, middle } = await open(page, Mode.Instant, true)
      const center = (await button(page, 'Tools').boundingBox())!
      const neighbor = (await button(page, name).boundingBox())!
      const gap = Math.abs(neighbor.x - center.x) - center.width
      expect(gap).toBeCloseTo(12, 1)
      const x = middle.x + (side * (center.width + gap)) / 2
      const glass = await deck(page).evaluate(
        (el, point) => el.ownerDocument.elementFromPoint(point.x, point.y) === el,
        { x, y: middle.y },
      )
      expect(glass).toBe(true)
      await page.mouse.click(x, middle.y)
      await expect(deck(page)).toBeHidden()
      await expect(page.getByLabel('Selected window')).toHaveText('Tools')
      await button(page, 'Picker').click()
      await expect(deck(page)).toBeVisible()
      await page.touchscreen.tap(middle.x + side * (box.width / 2 - 23), middle.y)
      await expect(deck(page)).toBeHidden()
      await expect(page.getByLabel('Selected window')).toHaveText(name)
      await expect(requests(page)).toHaveText('0')
    })
  }
}

async function returnFromChooser(page: Page, keepHostFocus: boolean) {
  await page.getByRole('article').evaluateAll((clients) => {
    for (const client of clients) {
      const field = document.createElement('input')
      field.setAttribute('aria-label', client.textContent + ' editor')
      client.append(field)
    }
  })
  const { box } = await open(page, Mode.Animated, true)
  const target = button(page, CHOOSER)
  await target.focus()
  await expect.poll(async () => (await target.boundingBox())!.x - box.x).toBeCloseTo(38, 2)
  const outside = page.getByLabel('Other application')
  if (keepHostFocus) {
    await target.evaluate(
      (el, field) => {
        el.addEventListener('click', () => field.focus(), { once: true })
      },
      (await outside.elementHandle())!,
    )
  }
  await target.getByText(CHOOSER, { exact: true }).tap()
  await expect(deck(page)).toBeHidden()
  const tools = page.getByLabel('Tools editor')
  const app = page.getByRole('article').filter({ hasText: 'Tools' })
  await expect.poll(async () => (await app.boundingBox())?.width).toBe(box.width)
  await page.keyboard.type('ink')
  await expect(tools).toHaveValue(keepHostFocus ? '' : 'ink')
  await expect(outside).toHaveValue(keepHostFocus ? 'ink' : '')
  await expect(page.getByLabel('Notes editor')).toHaveValue('')
  await expect(requests(page)).toHaveText('1')
}

function actionCases() {
  test('the offscreen client receives typing after a chooser opens no window', async ({ page }) =>
    returnFromChooser(page, false))

  test('the client leaves typing with a field the chooser focused', async ({ page }) =>
    returnFromChooser(page, true))

  for (const input of ['touch', 'mouse', 'Enter', 'Space']) {
    test(`the nested chooser runs once by ${input}`, async ({ page }) => {
      await open(page, Mode.Animated)
      const target = await focusChooser(page)
      const icon = target.getByText(CHOOSER, { exact: true })
      if (input === 'touch') await icon.tap()
      else if (input === 'mouse') await icon.click()
      else await page.keyboard.press(input)
      await expect(deck(page)).toBeHidden()
      await expect(requests(page)).toHaveText('1')
      await expect(page.getByLabel('Terminal requests')).toBeEmpty()
      await button(page, 'Start terminal').click()
      await expect(page.getByLabel('Terminal requests')).toHaveText('1')
    })
  }

  test('Escape cancels a chooser drag without consuming the next keyboard activation', async ({
    page,
  }) => {
    const { middle } = await open(page, Mode.Instant)
    const target = await focusChooser(page)
    await page.mouse.move(middle.x, middle.y)
    await page.mouse.down()
    await page.mouse.move(middle.x, middle.y - 140, { steps: 4 })
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(deck(page)).toBeVisible()
    await expect(requests(page)).toHaveText('0')
    await expect(target).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(requests(page)).toHaveText('1')
  })
}

function focusLeft(el: HTMLElement | SVGElement) {
  el.focus()
  return el.getBoundingClientRect().x
}

function motionCases() {
  test('a second keyboard focus interrupts the first pan at its drawn position', async ({
    page,
  }) => {
    const { box } = await open(page, Mode.Animated)
    const notes = button(page, 'Notes')
    const target = button(page, CHOOSER)
    const positions = await target.evaluate(
      async (el, next) => {
        const x = () => el.getBoundingClientRect().x
        const initial = x()
        el.focus()
        await new Promise(requestAnimationFrame)
        await new Promise(requestAnimationFrame)
        const moving = x()
        next.focus()
        return { initial, moving, caught: x() }
      },
      (await notes.elementHandle())!,
    )
    expect(positions.moving).toBeLessThan(positions.initial)
    expect(positions.moving).toBeGreaterThan(box.x + 38)
    expect(positions.caught).toBeCloseTo(positions.moving)
    await expect.poll(async () => (await notes.boundingBox())!.x - box.x).toBeCloseTo(38, 2)
    await page.keyboard.press('Space')
    await expect(page.getByRole('article')).toHaveText(['Notes'])
  })

  for (const mode of Object.values(Mode)) {
    test(`${mode} settles in the same task with instant or system-reduced motion`, async ({
      page,
    }) => {
      if (mode === Mode.Animated) await page.emulateMedia({ reducedMotion: 'reduce' })
      const { box } = await open(page, mode)
      const left = await button(page, 'Notes').evaluate(focusLeft)
      expect(left - box.x).toBeCloseTo(38, 1)
      await page.keyboard.press('Enter')
      await expect(page.getByRole('article')).toHaveText(['Notes'])
    })
  }

  test('a keyboard inset mid-launch keeps the arriving card at its current scale', async ({
    page,
  }) => {
    await page.getByLabel('Open scratchpad directly').check()
    const { box } = await open(page, Mode.Animated)
    const target = await focusChooser(page)
    const fit = await button(page, 'Fit keyboard').evaluateHandle((el) => el as HTMLButtonElement)
    const sample = await target.evaluate(async (el: HTMLButtonElement, fit) => {
      const start = el.getBoundingClientRect().width
      el.click()
      const app = document.querySelector<HTMLElement>('[data-testid="Scratchpad"]')!
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      const before = app.getBoundingClientRect().width
      const height = app.offsetHeight
      fit.click()
      return {
        start,
        before,
        after: app.getBoundingClientRect().width,
        height,
        fitted: app.offsetHeight,
      }
    }, fit)
    expect(sample.before).toBeGreaterThan(sample.start)
    expect(sample.before).toBeLessThan(box.width)
    expect(sample.after).toBeCloseTo(sample.before, 1)
    expect(sample.fitted).toBeLessThan(sample.height)
    await expect
      .poll(async () => (await page.getByTestId('Scratchpad').boundingBox())!.width)
      .toBeCloseTo(box.width, 1)
    await expect(page.getByLabel('Selected window')).toHaveText('Scratchpad')
    await expect(requests(page)).toHaveText('1')
  })
}

function gestureCases() {
  test('a real touch carries a card along the edge and keeps focus through reorder', async ({
    browserName,
    page,
  }) => {
    test.skip(browserName !== 'chromium', 'Real touch drags use Chromium CDP')
    const { middle, box } = await open(page, Mode.Animated, true)
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x?: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: x === undefined ? [] : [{ x, y: middle.y }],
      })
    const held = button(page, 'Tools')
    await touch('touchStart', middle.x)
    await expect.poll(async () => (await held.boundingBox())!.width).toBeLessThan(240)
    await touch('touchMove', box.x + box.width - 2)
    await expect
      .poll(async () => (await button(page, 'Clock').boundingBox())!.x)
      .toBeLessThan(middle.x)
    await touch('touchEnd')
    await expect(deck(page).getByRole('button')).toHaveText([
      'Pick Notes',
      'Pick Mail',
      'Pick Files',
      'Pick Clock',
      'Pick Tools',
      CHOOSER,
    ])
    await expect(held).toBeFocused()
    await expect(requests(page)).toHaveText('0')
  })

  test('a vertical throw closes only the nested card that was pressed', async ({ page }) => {
    const { middle } = await open(page, Mode.Instant, true)
    await page.mouse.move(middle.x, middle.y)
    await page.mouse.down()
    await page.mouse.move(middle.x, middle.y - 300, { steps: 4 })
    await page.mouse.up()
    await expect(deck(page).getByRole('button')).toHaveText([
      'Pick Notes',
      'Pick Mail',
      'Pick Files',
      'Pick Clock',
      CHOOSER,
    ])
    await expect(requests(page)).toHaveText('0')
  })

  test('a replacement abandons the drag, keeps the client and retires every tile', async ({
    page,
  }) => {
    const mount = (await page.getByRole('article').filter({ hasText: 'Tools' }).elementHandle())!
    const { middle } = await open(page, Mode.Instant)
    const chooser = await focusChooser(page)
    const old = (await chooser.elementHandle())!
    await page.mouse.move(middle.x, middle.y)
    await page.mouse.down()
    await page.mouse.move(middle.x + 80, middle.y)
    await button(page, 'Phone').evaluate((el: HTMLButtonElement) => el.click())
    await page.mouse.up()
    await expect(page.getByLabel('Retired tiles')).toHaveText('3')
    expect(await mount.evaluate((el) => el.isConnected)).toBe(true)
    await button(page, 'Picker').click()
    await old.evaluate((el) => (el as HTMLButtonElement).click())
    await expect(button(page, 'New terminal')).toBeVisible()
    await expect(requests(page)).toHaveText('0')
    await expect(page.getByLabel('Terminal requests')).toBeEmpty()
    await button(page, 'Detach').click()
    await expect(page.getByRole('main')).toBeEmpty()
  })
}

export function pickerCases(url: () => string) {
  test.describe('picker parts', () => {
    test.use({ hasTouch: true, viewport: { width: 1400, height: 900 } })
    test('a subpixel pitch leaves the focused client visible and tappable', async ({ page }) =>
      checkOverlap(page, url(), -313.995, 8))
    test('ordinary overlap leaves the focused client visible and tappable', async ({ page }) =>
      checkOverlap(page, url(), -12, -12))
    test.describe('standard gap', () => standardCases(url))
  })
}

function standardCases(url: () => string) {
  test.beforeEach(async ({ page }) => {
    await navigate(page, url())
    await expect(page.getByRole('article')).toHaveCount(2)
  })
  geometryCases()
  actionCases()
  motionCases()
  gestureCases()
}
