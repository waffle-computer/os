import { expect } from '@playwright/test'
import { confirmBar, current, open, ready, screen, test } from './workspace'

test('a second owner can acquire after deliberate release during library writes and finish the same install', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000)
  const permit = Promise.withResolvers<void>()
  await page.route('**/python-stdlib.tgz', async (route) => {
    await permit.promise
    await route.continue()
  })
  await open(page)
  const owner = await current(page)
  const other = await context.newPage()
  await other.goto('/')
  await expect.poll(() => screen(other)).toContain('Take over or retry?')
  await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/note', 'handoff'))
  const writing = owner.evaluate(async (s) => {
    const root = await s.runtime.filesystem.root('/', { symlinks: 'reject' })
    const decoder = new TextDecoder()
    async function draft() {
      for await (const page of root.readdir('.waffle')) {
        const name = page
          .map((entry) => decoder.decode(entry.name))
          .find((name) => name.startsWith('draft-'))
        if (name) return '.waffle/' + name
      }
      return undefined
    }
    try {
      for (;;) {
        const path = await draft()
        if (path && (await root.stat(path + '/Lib/__future__.py').catch(() => undefined))) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    } finally {
      await root.close()
    }
  })
  permit.resolve()
  await writing
  await other.keyboard.press('t')
  await expect(other.getByRole('status')).toContainText('declined')
  const releaseBar = confirmBar(page, 'release-workspace')
  await expect(releaseBar).toBeVisible()
  await releaseBar.locator('[data-action="release"]').click()
  await expect.poll(() => screen(page)).toContain('Workspace released')
  await other.keyboard.press('r')
  await ready(other)
  const successor = await current(other)
  const result = await successor.evaluate(async (s) => {
    await s.installProgram('python')
    return {
      state: await s.status(),
      sentinel: await s.runtime.filesystem.readText('/home/user/note'),
    }
  })
  expect(result.state.pending).toBe(0)
  expect(result.sentinel).toBe('handoff')
  await other.close()
})

function pauseInflation() {
  const inflate = DecompressionStream
  const cancelled = Promise.withResolvers<void>()
  class Paused extends inflate {
    override get readable() {
      const stream = super.readable
      const reader = stream.getReader()
      return new ReadableStream<Uint8Array<ArrayBuffer>>({
        async pull(controller) {
          const part = await reader.read()
          if (part.done) return controller.close()
          performance.mark('inflating')
          await cancelled.promise
        },
        async cancel(reason) {
          cancelled.resolve()
          await reader.cancel(reason)
          performance.mark('cancelled')
        },
      })
    }
  }
  globalThis.DecompressionStream = Paused
}

test('deliberate release cancels active archive inflation before releasing the disk', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000)
  await page.addInitScript(pauseInflation)
  await open(page)
  await page.waitForFunction(() => performance.getEntriesByName('inflating').length > 0, null, {
    timeout: 120_000,
  })
  const other = await context.newPage()
  await other.goto('/')
  await expect.poll(() => screen(other)).toContain('Take over or retry?')
  await other.keyboard.press('t')
  const releaseBar = confirmBar(page, 'release-workspace')
  await expect(releaseBar).toBeVisible()
  await releaseBar.locator('[data-action="release"]').click()
  await expect.poll(() => screen(page)).toContain('Workspace released')
  expect(await page.evaluate(() => performance.getEntriesByName('cancelled').length)).toBe(1)
  await other.keyboard.press('r')
  await ready(other)
  const owner = await current(other)
  await owner.evaluate((s) => s.installProgram('python'))
  await other.close()
})
