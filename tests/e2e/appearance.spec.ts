import { expect, type Locator, type Page } from '@playwright/test'
import { ShellMode } from '../../src/wm'
import { appearanceOptions } from '../consumers/appearance'
import { rendered, submit } from './console'
import { FIRST_TERMINAL, loadDesktopModule, openTerminalWindow, windowFrame } from './desktop'
import { openWithoutTerminal, queueTerminals } from './early'
import { raw } from './raw'
import { shellOptions } from './shell-options'
import { open, ready, screen, test } from './workspace'

const options = '(' + appearanceOptions.toString() + ')()'

async function choose(page: Page, name: string) {
  // Leave the guest's input focused even when the terminal is still opening.
  await page
    .getByRole('button', { name, exact: true })
    .evaluate((node: HTMLButtonElement) => node.click())
  await rendered(page)
}

/** The guest reads TIOCGWINSZ on entry and after each SIGWINCH. */
async function grid(page: Page) {
  const size = /size (\d+)x(\d+)$/.exec(await screen(page))
  if (!size) throw new Error('Guest has not reported its terminal grid')
  return { columns: Number(size[1]), rows: Number(size[2]) }
}

async function colors(terminal: Locator) {
  const png = (await terminal.screenshot()).toString('base64')
  return terminal.evaluate(async (_, data) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(image, 0, 0)
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    const counts = new Map<number, number>()
    for (let i = 0; i < pixels.length; i += 4) {
      const rgb = (pixels[i]! << 16) | (pixels[i + 1]! << 8) | pixels[i + 2]!
      counts.set(rgb, (counts.get(rgb) ?? 0) + 1)
    }
    return Array.from(counts)
      .filter(([, count]) => count > 100)
      .map(([color]) => color.toString(16))
  }, png)
}

async function marker(page: Page) {
  await submit(page, String.raw`printf '\033[41m      \033[0mend\n'`)
  await expect.poll(() => screen(page)).toMatch(/      end\n~ \$$/)
}

test('console applies the initial palette, changes the live grid and resets on the same canvas', async ({
  page,
}) => {
  await shellOptions(page, '', options, ShellMode.Console)
  await open(page)
  const terminal = page.locator('#terminal')
  const view = terminal.locator('.ghostty-webgpu')
  const original = await view.elementHandle()
  const clipboard = await page.evaluateHandle(() => {
    const writes: unknown[] = []
    const record = async (data: unknown) => {
      writes.push(data)
    }
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: record, write: record } })
    return writes
  })
  await submit(page, String.raw`printf '\033]52;c;aGVsbG8=\007done\n'`)
  await expect.poll(() => screen(page)).toMatch(/\ndone\n~ \$$/)
  await marker(page)
  expect(await clipboard.jsonValue()).toEqual([])
  await expect.poll(() => colors(terminal)).toEqual(expect.arrayContaining(['123456', 'ff8585']))
  await raw(page)
  const initial = await grid(page)
  await choose(page, 'Large text')
  await expect.poll(async () => (await grid(page)).columns).toBeLessThan(initial.columns)
  const large = await grid(page)
  expect(large.rows).toBeLessThan(initial.rows)
  await expect.poll(() => colors(terminal)).toEqual(expect.arrayContaining(['203040', 'ff7700']))
  await choose(page, 'Stock text')
  await expect.poll(async () => (await grid(page)).columns).toBeGreaterThan(initial.columns)
  const stock = await grid(page)
  expect(stock.rows).toBeGreaterThan(initial.rows)
  await expect.poll(() => colors(terminal)).toEqual(expect.arrayContaining(['11131a', 'ff8585']))
  expect(await view.evaluate((node, saved) => node === saved && node.isConnected, original)).toBe(
    true,
  )
  await choose(page, 'Large text')
  await expect.poll(() => grid(page)).toEqual(large)
  await choose(page, 'Stock text')
  await expect.poll(() => grid(page)).toEqual(stock)
  console.log(test.info().project.name, 'Console guest', { initial, large, stock })
  await choose(page, 'End appearance example')
  await expect(terminal.locator('canvas')).toHaveCount(0)
  const stage = page.locator('#desktop-stage')
  await expect
    .poll(() => stage.evaluate((node) => node.style.getPropertyValue('--wos-terminal-background')))
    .toBe('')
})

test('pending and subsequent terminals share the current appearance across remount', async ({
  page,
}) => {
  await shellOptions(page, '', options)
  const held = await openWithoutTerminal(page)
  try {
    await choose(page, 'Large text')
  } finally {
    held.release()
  }
  await ready(page)
  const desktop = await loadDesktopModule(page)
  const first = windowFrame(page, FIRST_TERMINAL)
  await expect(page.locator('#console .ghostty-webgpu')).toHaveCSS(
    'background-color',
    'rgba(32, 48, 64, 0)',
  )
  await marker(page)
  await expect.poll(() => colors(first)).toEqual(expect.arrayContaining(['203040', 'ff7700']))
  await raw(page)
  const firstLarge = await grid(page)
  await choose(page, 'Stock text')
  await expect.poll(async () => (await grid(page)).columns).toBeGreaterThan(firstLarge.columns)
  await choose(page, 'Large text')
  await expect.poll(() => grid(page)).toEqual(firstLarge)
  const pending = await queueTerminals(page)
  const second = openTerminalWindow(page, desktop)
  await expect.poll(pending.asked).toBe(1)
  await choose(page, 'Stock text')
  await pending.open(0)
  const frame = windowFrame(page, await second)
  await raw(page)
  const stock = await grid(page)
  await choose(page, 'Remount large')
  await expect.poll(async () => (await grid(page)).columns).toBeLessThan(stock.columns)
  const large = await grid(page)
  expect(large.rows).toBeLessThan(stock.rows)
  await expect(frame.locator('.ghostty-webgpu')).toHaveCSS(
    'background-color',
    'rgba(32, 48, 64, 0)',
  )
  const back = first.locator('.wos-win-body')
  for (const part of ['::before', '::after']) {
    await expect
      .poll(() =>
        back.evaluate((node, pseudo) => getComputedStyle(node, pseudo).backgroundColor, part),
      )
      .toBe('rgb(32, 48, 64)')
  }
  await expect(first.locator('.wos-terminal-mount')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  )
  await choose(page, 'Invalid family')
  await expect(page.locator('#desktop-stage')).toHaveCSS('--wos-terminal-background', '#203040')
  await expect(page.getByLabel('Rejected invalid family')).toHaveCount(1)
  expect(await grid(page)).toEqual(large)
  const next = openTerminalWindow(page, desktop)
  await pending.open(1)
  const third = windowFrame(page, await next)
  await expect(third.locator('.wos-terminal-mount')).toHaveCSS(
    'background-color',
    'rgb(32, 48, 64)',
  )
  await raw(page)
  expect(await grid(page)).toEqual(large)
  console.log(test.info().project.name, 'Desktop guest', {
    firstLarge,
    stock,
    large,
    subsequent: await grid(page),
  })
})

test('a secondary desktop follows the same live terminal palette through return', async ({
  page,
}) => {
  await shellOptions(page, '', options, ShellMode.Desktop, 1)
  await open(page, '/', ShellMode.Desktop)
  await marker(page)
  const pop = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Waffle OS', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Open desktop' }).click()
  const child = await pop
  try {
    await page.getByRole('combobox', { name: 'Move to…' }).selectOption({ label: 'Desktop 2' })
    const remote = windowFrame(child, FIRST_TERMINAL)
    await expect(remote.locator('.wos-terminal-mount canvas')).toBeVisible()
    await expect.poll(() => colors(remote)).toEqual(expect.arrayContaining(['123456', 'ff8585']))
    await choose(page, 'Large text')
    await expect.poll(() => colors(remote)).toEqual(expect.arrayContaining(['203040', 'ff7700']))
  } finally {
    await child.close()
  }
  const home = windowFrame(page, FIRST_TERMINAL)
  // The recovery frame can arrive first. Capture the one containing the returned surface.
  await expect(home.locator('.wos-terminal-mount canvas')).toBeVisible()
  await expect.poll(() => colors(home)).toEqual(expect.arrayContaining(['203040', 'ff7700']))
  await choose(page, 'Stock text')
  await expect.poll(() => colors(home)).toEqual(expect.arrayContaining(['11131a', 'ff8585']))
})
