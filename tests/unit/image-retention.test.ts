import { expect, test } from 'bun:test'
import { CONTROL, imagePath, PYTHON } from '../../src/session/catalog'
import { encode, rooted, stat, sync } from '../../src/session/disk'
import { formatStatusLines } from '../../src/session/host-commands'
import { management } from '../../src/session/ownership'
import { LINE_EDITOR_READS } from '../../src/session/shell-startup'
import { fixture } from './fixture'
import { BLENDER, dualFamilyImage } from './fixtures/payloads'
import { intercept } from './fixtures/publication'

const PROMPT = encode(`${LINE_EDITOR_READS}~ $ `)

async function switchedTwice() {
  const app = fixture(dualFamilyImage({ id: 'a' }).image)
  const { session, disk } = app
  await session.open()
  const first = (await session.status()).generation
  await session.installProgram(PYTHON)
  const second = (await session.status()).generation
  await session.installProgram(BLENDER)
  const selected = (await session.status()).generation
  const path = imagePath(second) + '/usr/bin/extra'
  await rooted(await disk, async (root) => {
    await root.symlink('/home/user', path)
    await sync(root)
  })
  return { ...app, first, second, selected, path }
}

test('pkg clean skips every live hold, even with edits, until the next boot', async () => {
  const { session, disk, first, second, selected, path } = await switchedTwice()
  try {
    expect(await session.cleanImages(async () => true)).toBe(true)
    expect((await session.status()).held).toEqual([])
    const held = await rooted(await disk, (root) => management(root, selected))
    expect(new Set(held)).toEqual(new Set([first, second]))
    await session.close()
    await session.open()
    const status = formatStatusLines(await session.status())
    expect(status).toContain('Previous image at /' + imagePath(first))
    expect(status).toContain('Previous image at /' + imagePath(second))
    const prompts: string[][] = []
    const cleaned = await session.cleanImages(async (paths) => {
      prompts.push(paths)
      return false
    })
    expect(cleaned).toBe(false)
    expect(prompts).toEqual([['/' + path]])
    expect((await session.status()).held).toEqual([second])
  } finally {
    await session.close()
  }
})

test('stopping during automatic cleanup leaves a durable retirement that the next prompt finishes', async () => {
  const { session, boots, disk, fs, first, second, selected, path } = await switchedTwice()
  const retiring = CONTROL + '/retiring-' + first
  const hold = CONTROL + '/hold-' + first
  const removing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  await session.close()
  intercept(fs, (root) => {
    const unlink = root.unlink.bind(root)
    root.unlink = async (name, options) => {
      if (String(name).startsWith(retiring + '/')) {
        removing.resolve()
        await resume.promise
      }
      const result = await unlink(name, options)
      if (name === hold) finished.resolve()
      return result
    }
  })
  try {
    await session.open()
    expect(await rooted(await disk, (root) => stat(root, imagePath(first)))).toBeDefined()
    session.onStopping = async () => resume.resolve()
    boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
    await removing.promise
    await session.close()
    await rooted(await disk, async (root) => {
      expect(await stat(root, retiring)).toBeDefined()
      expect(await stat(root, hold)).toBeDefined()
    })
    await session.open()
    boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
    await finished.promise
    await session.close()
    await rooted(await disk, async (root) => {
      expect(await stat(root, retiring)).toBeUndefined()
      expect(await management(root, selected)).toEqual([second])
      expect(await stat(root, path)).toBeDefined()
    })
  } finally {
    resume.resolve()
    await session.close()
  }
})
