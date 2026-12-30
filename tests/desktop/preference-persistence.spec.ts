import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { task } from '../e2e/desktop-controls'
import { withPersistentContext } from '../e2e/workspace'

const PREFERENCES = 'waffle.desktop.preferences'
const CACHE = 'waffle.desktop.wallpaper'
const PREFIX = '/waffle/desktop/wallpaper/'
const IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const original = readFileSync('src/desktop/themes/thumbs/tokyo-night-1-winding-road.webp')
const replacement = readFileSync('src/desktop/themes/thumbs/everforest-1-the-cedar-path.webp')
type UploadAction = 'Add wallpaper' | 'Replace image'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const myImage = (page: Page) => button(page, 'My image')

// WebKit's in-memory context can drop Cache Storage entries on reload while
// retaining localStorage. Give each wallpaper test its own empty disk profile.
const wallpaperTest = test.extend({
  context: async ({ playwright, browserName, baseURL, launchOptions, reducedMotion }, use) =>
    withPersistentContext(
      playwright[browserName],
      { ...launchOptions, baseURL, reducedMotion },
      use,
    ),
  page: async ({ context }, use) => use(context.pages()[0] ?? (await context.newPage())),
})

async function openAppearance(page: Page) {
  await task(page, 'Settings').click()
  await expect(page.getByRole('region', { name: 'Appearance' })).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await openAppearance(page)
  await expect(button(page, 'Tokyo Night')).toHaveAttribute('aria-pressed', 'true')
})

async function upload(page: Page, action: UploadAction, buffer: Buffer) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(page, action).click(),
  ])
  await chooser.setFiles({ name: 'photo.webp', mimeType: 'image/webp', buffer })
}

function saved(page: Page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '{}'), PREFERENCES)
}

async function selectedImage(page: Page) {
  await expect(myImage(page)).toHaveAttribute('aria-pressed', 'true')
  const id: string = (await saved(page)).image
  expect(id).toMatch(IMAGE_ID)
  return id
}

/** Gate one real write in this document. Release waits for the bytes to land before checking cleanup. */
function holdWallpaper({ cache, prefix }: { cache: string; prefix: string }) {
  // WebKit can return a fresh wrapper for window.caches. Intercept the methods
  // in this page's realm and track only handles opened for the wallpaper cache.
  const open = CacheStorage.prototype.open
  const put = Cache.prototype.put
  const stores = new WeakSet<Cache>()
  const resume = Promise.withResolvers<void>()
  let id = ''
  let writing: Promise<void> | undefined
  CacheStorage.prototype.open = async function (name) {
    const store = await open.call(this, name)
    if (name === cache) stores.add(store)
    return store
  }
  Cache.prototype.put = function (request, response) {
    const write = () => put.call(this, request, response)
    if (writing || !stores.has(this)) return write()
    const target = new URL(new Request(request).url).pathname
    if (!target.startsWith(prefix)) return write()
    id = target.slice(prefix.length)
    writing = resume.promise.then(write)
    return writing
  }
  return {
    candidate: () => id,
    release() {
      CacheStorage.prototype.open = open
      Cache.prototype.put = put
      resume.resolve()
      return writing
    },
  }
}

async function interruptUpload(page: Page, action: UploadAction, choose: () => Promise<string>) {
  const gate = await page.evaluateHandle(holdWallpaper, { cache: CACHE, prefix: PREFIX })
  let winner: string
  try {
    await upload(page, action, replacement)
    await expect.poll(() => gate.evaluate((held) => held.candidate())).toMatch(IMAGE_ID)
    winner = await choose()
    expect(await gate.evaluate((held) => held.candidate())).not.toBe(winner)
  } finally {
    await gate.evaluate((held) => held.release())
    await gate.dispose()
  }
  const stored = () =>
    page.evaluate(async (name) => {
      const keys = await (await caches.open(name)).keys()
      return keys.map((request) => new URL(request.url).pathname)
    }, CACHE)
  await expect.poll(stored).toEqual([PREFIX + winner])
  return winner
}

async function expectOriginal(page: Page, winner: string) {
  expect(await selectedImage(page)).toBe(winner)
  const bytes = await myImage(page)
    .locator('img')
    .evaluate(async (image: HTMLImageElement) => {
      const background = getComputedStyle(document.querySelector('#desktop')!).backgroundImage
      if (!background.includes(image.src))
        throw new Error('The selected wallpaper is not displayed')
      return Array.from(new Uint8Array(await (await fetch(image.src)).arrayBuffer()))
    })
  expect(Buffer.from(bytes)).toEqual(original)
}

wallpaperTest(
  'reselecting My image cancels a replacement already writing to the cache',
  async ({ page }) => {
    await upload(page, 'Add wallpaper', original)
    const first = await selectedImage(page)
    await interruptUpload(page, 'Replace image', async () => {
      await myImage(page).click()
      return first
    })
    await expectOriginal(page, first)
    await page.reload()
    await openAppearance(page)
    await expectOriginal(page, first)
  },
)

wallpaperTest(
  'an upload finishing late cannot replace a newer choice from another tab',
  async ({ page, context }) => {
    const other = await context.newPage()
    try {
      await other.goto('/')
      await openAppearance(other)
      await page.bringToFront()
      const winner = await interruptUpload(page, 'Add wallpaper', async () => {
        await other.bringToFront()
        await upload(other, 'Add wallpaper', original)
        const id = await selectedImage(other)
        await page.bringToFront()
        return id
      })
      await page.reload()
      await openAppearance(page)
      await expectOriginal(page, winner)
    } finally {
      await other.close()
    }
  },
)

test('a font edit in a second tab preserves the first tab’s theme and wallpaper on reload', async ({
  page,
  context,
}) => {
  const other = await context.newPage()
  try {
    await other.goto('/')
    await openAppearance(other)
    await expect(button(other, 'Tokyo Night')).toHaveAttribute('aria-pressed', 'true')
    await other
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('button', { name: 'Terminal' })
      .click()
    const font = other.getByRole('slider', { name: 'Font size' })
    await expect(font).toHaveAttribute('aria-valuetext', '15 px')
    await page.bringToFront()
    await button(page, 'Everforest').click()
    await expect(page.locator('#desktop')).toHaveAttribute('data-theme', 'everforest')
    await other.bringToFront()
    // The shared record has changed while this tab still has the earlier settings open.
    const forest = { theme: 'everforest', wall: 'everforest-1-the-cedar-path' }
    await expect.poll(() => saved(other)).toMatchObject(forest)
    await font.press('End')
    await expect(font).toHaveAttribute('aria-valuetext', '22 px')
    await other.reload()
    await expect(other.locator('#desktop')).toHaveCSS('--font', '22px')
    expect(await saved(other)).toMatchObject({ ...forest, font: 22 })
    await openAppearance(other)
    await expect(button(other, 'Everforest')).toHaveAttribute('aria-pressed', 'true')
    await expect(button(other, 'The cedar path')).toHaveAttribute('aria-pressed', 'true')
  } finally {
    await other.close()
  }
})

wallpaperTest('a failed cache read keeps the photo for the next reload', async ({ page }) => {
  await upload(page, 'Add wallpaper', original)
  const first = await selectedImage(page)
  const before = await saved(page)
  await page.addInitScript((name) => {
    if (sessionStorage.getItem(name)) return
    const match = CacheStorage.prototype.match
    CacheStorage.prototype.match = async function (request, options) {
      if (options?.cacheName !== name) return match.call(this, request, options)
      sessionStorage.setItem(name, 'unavailable')
      throw new Error('Unavailable')
    }
  }, CACHE)
  await page.reload()
  await openAppearance(page)
  await expect(myImage(page)).toHaveCount(0)
  await expect(page.locator('#desktop')).toHaveCSS('background-image', /liftoff/)
  expect(await saved(page)).toEqual(before)
  await page.reload()
  await openAppearance(page)
  await expectOriginal(page, first)
})

test('a wallpaper that cannot be downloaded comes back once its host answers', async ({
  page,
  context,
}) => {
  let offline = false
  await context.route('https://raw.githubusercontent.com/**', (route) =>
    offline
      ? route.abort()
      : route.fulfill({
          contentType: 'image/webp',
          headers: { 'cross-origin-resource-policy': 'cross-origin' },
          body: original,
        }),
  )
  const swirl = button(page, 'Swirl buck')
  const background = page.locator('#desktop')
  await swirl.click()
  await expect(swirl).toHaveAttribute('aria-pressed', 'true')
  const before = await saved(page)
  offline = true
  await page.reload()
  await openAppearance(page)
  await expect(background).toHaveCSS('background-image', /liftoff/)
  await expect(swirl).toHaveAttribute('aria-pressed', 'true')
  expect(await saved(page)).toEqual(before)
  offline = false
  await page.reload()
  await expect(background).toHaveCSS('background-image', /swirl-buck/)
})

test('a failed save leaves the built-in selected and shows an error for My image', async ({
  page,
}) => {
  await upload(page, 'Add wallpaper', original)
  await selectedImage(page)
  const still = button(page, 'Winding road')
  await still.click()
  await expect(still).toHaveAttribute('aria-pressed', 'true')
  await page.evaluate((prefs) => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === prefs) throw new Error('Quota')
      write.call(this, key, value)
    }
  }, PREFERENCES)
  await myImage(page).click()
  await expect(page.getByRole('alert')).toContainText('Could not save')
  await expect(still).toHaveAttribute('aria-pressed', 'true')
  await expect(myImage(page)).toHaveAttribute('aria-pressed', 'false')
})
