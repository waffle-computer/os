import { expect } from '@playwright/test'
import { submit } from './console'
import { current, follower, halted, open, ready, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

test('a follower finishes the install the leader powered off during library writes', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const permit = Promise.withResolvers<void>()
  await page.route('**/python-stdlib.tgz', async (route) => {
    await permit.promise
    await route.continue()
  })
  await open(page)
  const owner = await current(page)
  const other = await follower(page)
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
        if (
          path &&
          (await root.stat(path + '/usr/local/lib/python3.15/__future__.py').catch(() => undefined))
        )
          return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    } finally {
      await root.close()
    }
  })
  permit.resolve()
  await writing
  await submit(page, 'poweroff')
  await halted(page)
  await ready(other)
  const successor = await current(other)
  const sentinel = await successor.evaluate(async (s) => {
    await s.installProgram('python')
    return s.runtime.filesystem.readText('/home/user/note')
  })
  await expect
    .poll(() => successor.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject({ pending: 0, failed: 0 })
  expect(sentinel).toBe('handoff')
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

test('powering off cancels active archive inflation before the follower takes the disk', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await page.addInitScript(pauseInflation)
  await open(page)
  await page.waitForFunction(() => performance.getEntriesByName('inflating').length > 0, null, {
    timeout: 120_000,
  })
  const other = await follower(page)
  await submit(page, 'poweroff')
  await halted(page)
  expect(await page.evaluate(() => performance.getEntriesByName('cancelled').length)).toBe(1)
  await ready(other)
  const owner = await current(other)
  await owner.evaluate((s) => s.installProgram('python'))
  await other.close()
})

// Queue page tasks during both inflation and member verification.
// Count progress at delivery without relying on a particular machine speed.
function observeInflation() {
  // After the last gzip input, give other downloads more calls than there
  // are programs. Only the library contains hundreds of files.
  function observeVerification() {
    const digest = crypto.subtle.digest
    const channel = new MessageChannel()
    let calls = 0
    channel.port1.onmessage = () => {
      performance.mark('verification-turn', { detail: calls })
      crypto.subtle.digest = digest
      channel.port1.close()
      channel.port2.close()
    }
    crypto.subtle.digest = (algorithm, data) => {
      if (++calls === 128) channel.port2.postMessage(null)
      return digest.call(crypto.subtle, algorithm, data)
    }
  }

  const inflate = DecompressionStream
  function observe(writer: WritableStreamDefaultWriter<BufferSource>) {
    const write = writer.write.bind(writer)
    let writes = 0
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      performance.mark('page-turn', { detail: writes })
      channel.port1.close()
      channel.port2.close()
    }
    writer.write = (bytes) => {
      if (++writes === 1) channel.port2.postMessage(null)
      return write(bytes)
    }
    const close = writer.close.bind(writer)
    writer.close = () => {
      observeVerification()
      performance.mark('gzip-close', { detail: writes })
      return close()
    }
    return writer
  }
  class Observed extends inflate {
    override get writable() {
      const stream = super.writable
      const getWriter = stream.getWriter.bind(stream)
      stream.getWriter = () => observe(getWriter())
      return stream
    }
  }
  globalThis.DecompressionStream = Observed
}

test('the page can process tasks during Python inflation and member verification', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await page.addInitScript(observeInflation)
  await open(page)
  const owner = await current(page)
  await owner.evaluate((s) => s.installProgram('python'))
  const members = await owner.evaluate(
    (s) => s.platform.image.payloads['python/stdlib']!.payloadFiles,
  )
  const [turn, total, verified] = await page.evaluate(() =>
    ['page-turn', 'gzip-close', 'verification-turn'].map((name) => {
      const entries = performance.getEntriesByName(name, 'mark') as PerformanceMark[]
      if (entries.length !== 1) throw new Error('Missing or repeated ' + name)
      return entries[0]!.detail as number
    }),
  )
  expect(turn).toBeGreaterThan(0)
  expect(turn).toBeLessThan(total!)
  expect(verified).toBeLessThan(members)
  await owner.evaluate((s) => s.close())
})
