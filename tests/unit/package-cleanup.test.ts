import { expect, test } from 'bun:test'
import { CONTROL, imagePath, PYTHON } from '../../src/session/catalog'
import { rooted, stat, sync } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { management } from '../../src/session/ownership'
import { Provisioner, type Exclusive } from '../../src/session/provision'
import { publish, settle } from '../../src/session/publisher'
import { fixture } from './fixture'
import { dualFamilyImage } from './fixtures/payloads'
import { intercept } from './fixtures/publication'
import { PYTHON_PATH } from './fixtures/python-archive'

const signal = new AbortController().signal
type App = ReturnType<typeof fixture>

async function editGeneration(disk: App['disk'], generation: string) {
  const path = imagePath(generation) + '/usr/bin/extra'
  await rooted(await disk, async (root) => {
    await root.symlink('/home/user', path)
    await sync(root)
  })
  return '/' + path
}

async function editedImage() {
  const app = fixture()
  await app.session.open()
  const { generation } = await app.session.status()
  await app.session.close()
  const path = await editGeneration(app.disk, generation)
  const { image, py } = dualFamilyImage({ id: 'b' })
  app.platform.image = image
  return { ...app, generation, path, image, py }
}

async function interruptRetirement(disk: App['disk'], generation: string) {
  await rooted(await disk, async (root) => {
    const retiring = CONTROL + '/retiring-' + generation
    await root.rename(imagePath(generation), retiring, { noReplace: true })
    await sync(root)
  })
}

function pauseRetirement(fs: App['fs'], id: string) {
  const hold = CONTROL + '/hold-' + id
  const removing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const removed = Promise.withResolvers<void>()
  let paused = false
  intercept(fs, (root) => {
    const unlink = root.unlink.bind(root)
    const read = root.stat.bind(root)
    root.unlink = async (path, options) => {
      if (path !== hold) return unlink(path, options)
      paused = true
      removing.resolve()
      await resume.promise
      paused = false
      const result = await unlink(path, options)
      removed.resolve()
      return result
    }
    root.stat = async (path, options) => {
      // If publication overtakes cleanup, remove the listed hold before identification.
      if (!paused || path !== hold) return read(path, options)
      resume.resolve()
      await removed.promise
      return read(path, options)
    }
  })
  let slot = Promise.resolve()
  let queued = 0
  const done = () => {
    queued--
  }
  const exclusive: Exclusive = (work) => {
    // Otherwise publication queues behind the paused unlink. Let cleanup finish.
    if (paused && queued) resume.resolve()
    queued++
    const next = slot.then(work)
    slot = next.then(done, done)
    return next
  }
  return { removing: removing.promise, resume: resume.resolve, exclusive }
}

async function overlapCleanup(interrupted: boolean) {
  const { platform, disk, options, fs, generation, path, image, py } = await editedImage()
  const previous = await rooted(await disk, (root) => readManifest(root, generation))
  const runtime = platform.createRuntime(options[0]!)
  const { filesystem } = runtime
  const gate = pauseRetirement(fs, generation)
  let provisioner: Provisioner | undefined
  try {
    const { record, pending } = await publish(filesystem, { image, previous, signal, live: false })
    await settle(filesystem, record, signal)
    if (interrupted) await interruptRetirement(disk, generation)
    const held = await rooted(filesystem, (root) => management(root, record.generation))
    expect(held).toEqual([generation])
    provisioner = new Provisioner(
      filesystem,
      image,
      record,
      held,
      pending,
      gate.exclusive,
      (error) => {
        throw error
      },
      () => {},
    )
    const prompts: string[][] = []
    const cleanup = provisioner.cleanup(signal, async (paths) => {
      prompts.push(paths)
      return true
    })
    await Promise.race([gate.removing, cleanup])
    await Promise.all([cleanup, provisioner.install(PYTHON, signal)])
    expect(prompts).toEqual(interrupted ? [] : [[path]])
    const status = provisioner.status()
    expect(status.generation).not.toBe(record.generation)
    expect(status.held).toEqual([])
    await rooted(filesystem, async (root) => {
      expect(await management(root, status.generation)).toEqual([])
      const python = await root.readFile(imagePath(status.generation) + PYTHON_PATH)
      expect(python.bytes).toEqual(py.bytes)
    })
  } finally {
    gate.resume()
    await provisioner?.stop()
    await runtime.dispose()
  }
}

test('confirmed cleanup cannot remove a listed hold during Python publication', () =>
  overlapCleanup(false))

test('resuming interrupted cleanup also serializes hold removal with publication', () =>
  overlapCleanup(true))

test('publishing while cleanup asks for confirmation preserves the new hold', async () => {
  const { session, disk, generation, path } = await editedImage()
  try {
    await session.open()
    const before = await session.status()
    expect(before.held).toEqual([generation])
    await editGeneration(disk, before.generation)
    const cleaned = await session.cleanImages(async (paths) => {
      expect(paths).toEqual([path])
      await session.installProgram(PYTHON)
      return true
    })
    expect(cleaned).toBe(true)
    const status = await session.status()
    expect(status.generation).not.toBe(before.generation)
    expect(status.held).toEqual([before.generation])
    await rooted(await disk, async (root) => {
      expect(await management(root, status.generation)).toEqual([before.generation])
      expect(await stat(root, imagePath(generation))).toBeUndefined()
    })
  } finally {
    await session.close()
  }
})
