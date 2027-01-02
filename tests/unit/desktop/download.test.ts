import { expect, test } from 'bun:test'
import { fixture } from '../fixture'
import { HOME_PATH } from '../../../src/session/home/files'
import { Mode } from '../../../src/session/catalog'
import { encode, rooted, write } from '../../../src/session/disk'

test('retiring a Home view interrupts a stalled destination and rejects later downloads', async () => {
  const { session, disk } = fixture()
  const view = new AbortController()
  const stalled = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  await session.open()
  try {
    await rooted(await disk, (root) =>
      write(root, 'home/user/data', encode('from a guest'), Mode.Data, view.signal),
    )
    const port = await session.openDesktopFiles(view.signal)
    const entry = (await port.list(HOME_PATH)).find((item) => item.name === 'data')!
    const other = new AbortController()
    const pending = port.download!(
      entry,
      () => {
        started.resolve()
        return stalled.promise
      },
      other.signal,
    )
    await Promise.race([started.promise, pending])
    view.abort()
    await expect(pending).rejects.toHaveProperty('name', 'AbortError')
    await port.dispose()
    await expect(port.download!(entry, async () => {}, other.signal)).rejects.toHaveProperty(
      'name',
      'AbortError',
    )
  } finally {
    stalled.resolve()
    await session.close()
  }
})
