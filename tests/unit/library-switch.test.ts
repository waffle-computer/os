import { expect, test } from 'bun:test'
import {
  CONTROL,
  CURRENT,
  imagePath,
  Mode,
  PYTHON,
  PYTHON_STDLIB_KEY,
} from '../../src/session/catalog'
import { decode, DURABLE, encode, link, rooted, stat, sync, write } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { management, selection, target } from '../../src/session/ownership'
import { HaltReason, Phase } from '../../src/session/state'
import {
  archiveUrl,
  descriptor,
  FAILED,
  GREP,
  MOVED,
  PROGRAM,
  programs,
  PYTHON_PATH,
  setPayloadUrl,
} from './fixtures/pending'
import { intercept, nextSettlement } from './fixtures/publication'

const JOURNAL = CONTROL + '/pending'
const holdPath = (id: string) => CONTROL + '/hold-' + id
const EDIT = 'late'
const signal = new AbortController().signal

async function beforeLibrary() {
  const app = programs(GREP, PYTHON)
  const { session, platform } = app
  await session.open()
  await session.installProgram(GREP)
  const error = await session.installProgram(PYTHON).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).toContain('length mismatch')
  const { generation } = await session.status()
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, archiveUrl)
  return { ...app, generation, path: imagePath(generation) + PROGRAM }
}

type App = Awaited<ReturnType<typeof beforeLibrary>>

async function replaceGrep({ disk, generation, path }: App) {
  await rooted(await disk, async (root) => {
    expect((await link(root, CURRENT))?.target).toBe(target(generation))
    await write(root, MOVED, encode(EDIT), Mode.Data, signal)
    await root.rename(MOVED, path)
    await sync(root)
  })
}

const Switch = {
  Writes: 'a replacement during library writes',
  Normal: 'a last-moment replacement',
  Reconciled: 'a lost reply with a committed receipt',
  Lost: 'a lost reply without reconciliation',
  Close: 'a failed publication handle close',
  Both: 'a failed close masking an uncertain switch',
  Stop: 'a stop just after the durable switch',
} as const
type Switch = (typeof Switch)[keyof typeof Switch]

function editDuringSwitch(app: App, outcome: Switch) {
  const { fs, generation, session } = app
  const open = fs.root
  let switched = false
  const uncertain = outcome === Switch.Lost || outcome === Switch.Both
  intercept(fs, (root) => {
    const create = root.open.bind(root)
    const replace = root.replaceSymlink.bind(root)
    const close = root.close.bind(root)
    const symlink = root.symlink.bind(root)
    const save = root.sync.bind(root)
    let publisher = false
    let held = false
    let durable = false
    root.symlink = async (destination, path) => {
      await symlink(destination, path)
      if (path === holdPath(generation)) held = true
    }
    root.sync = async () => {
      const result = await save()
      if (held && result.kind === DURABLE) durable = true
      return result
    }
    root.open = async (name, options) => {
      if (outcome === Switch.Writes && String(name).endsWith('/usr/local/lib/python3.15/os.py'))
        await replaceGrep(app)
      return create(name, options)
    }
    root.replaceSymlink = async (...args) => {
      // The separate writer's sync must not be what makes the hold durable.
      expect(durable).toBe(true)
      expect(args[0]).toBe(CURRENT)
      expect((await link(root, holdPath(generation)))?.target).toBe(target(generation))
      if (outcome !== Switch.Writes) await replaceGrep(app)
      const result = await replace(...args)
      publisher = true
      switched = true
      if (outcome === Switch.Stop) void session.close()
      if (uncertain || outcome === Switch.Reconciled) throw new Error('lost reply')
      return result
    }
    root.close = async () => {
      await close()
      if (publisher && (outcome === Switch.Close || outcome === Switch.Both))
        throw new Error('close failed')
    }
    if (switched && uncertain) root.reconcile = async () => Promise.reject(new Error('unavailable'))
  })
  return () => {
    fs.root = open
    expect(switched).toBe(true)
  }
}

async function switchWithEdit(app: App, outcome: Switch) {
  const { session, generation } = app
  const closed = Promise.withResolvers<void>()
  session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing) closed.resolve()
  }
  const restore = editDuringSwitch(app, outcome)
  const install = session.installProgram(PYTHON)
  const settled =
    outcome === Switch.Normal || outcome === Switch.Writes || outcome === Switch.Reconciled
  if (settled) {
    await install
    expect((await session.status()).held).toEqual([generation])
    await session.close()
  } else {
    const error = await install.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    await closed.promise
    expect(session.state.haltReason).toBe(HaltReason.PowerOff)
    if (outcome !== Switch.Stop) expect(session.state.message).toContain('Reopen')
  }
  restore()
  return rooted(await app.disk, async (root) => {
    const { id } = await selection(root)
    expect(id).not.toBe(generation)
    expect(Boolean(await stat(root, JOURNAL))).toBe(!settled)
    expect(decode((await root.readFile(app.path)).bytes)).toBe(EDIT)
    expect((await readManifest(root, id!)).payloads[PYTHON_STDLIB_KEY]).toBe(descriptor.sha256)
    expect(Boolean((await root.stat(imagePath(id!) + PYTHON_PATH)).pending)).toBe(!settled)
    return id!
  })
}

test.each(Object.values(Switch))(
  'the prior edit survives %s, reopen and declined cleanup',
  async (outcome) => {
    const app = await beforeLibrary()
    const { session, disk, path, generation, platform } = app
    try {
      const current = await switchWithEdit(app, outcome)
      setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, FAILED)
      await session.open()
      await session.installProgram(PYTHON)
      expect(await session.status()).toMatchObject({
        generation: current,
        held: [generation],
        installed: 2,
      })
      const declined = await session.cleanImages(async (paths) => {
        expect(paths).toContain('/' + path)
        return false
      })
      expect(declined).toBe(false)
      await rooted(await disk, async (root) => {
        expect(await management(root, current)).toEqual([generation])
        expect(decode((await root.readFile(path)).bytes)).toBe(EDIT)
        expect(decode((await root.readFile(imagePath(current) + PROGRAM)).bytes)).toBe(GREP)
      })
    } finally {
      await session.close()
    }
  },
)

test('a refused switch rolls back the hold and a clean retry retires the prior image before filling Python', async () => {
  const { session, disk, fs, generation } = await beforeLibrary()
  const open = fs.root
  intercept(fs, (root) => {
    root.replaceSymlink = async () => {
      expect(await link(root, holdPath(generation))).toBeDefined()
      throw new Error('switch refused')
    }
  })
  const failure = await session.installProgram(PYTHON).catch((error: unknown) => error)
  expect(failure).toEqual(new Error('switch refused'))
  fs.root = open
  expect((await session.status()).generation).toBe(generation)
  await rooted(await disk, async (root) => {
    expect((await selection(root)).id).toBe(generation)
    expect(await management(root, generation)).toEqual([])
  })
  const settled = nextSettlement(fs)
  intercept(fs, (root) => {
    const fill = root.fillPending.bind(root)
    root.fillPending = async (...args) => {
      const selected = (await selection(root)).id!
      expect(selected).not.toBe(generation)
      expect(await management(root, selected)).toEqual([])
      expect(await stat(root, imagePath(generation))).toBeUndefined()
      expect((await readManifest(root, selected)).payloads[PYTHON_STDLIB_KEY]).toBe(
        descriptor.sha256,
      )
      expect((await root.stat(imagePath(selected) + PYTHON_PATH)).ino).toBe(args[0].ino)
      return fill(...args)
    }
  })
  await session.installProgram(PYTHON)
  await settled
  expect(await session.status()).toMatchObject({ installed: 2, held: [] })
  await session.close()
})

const Fault = { Stat: 'a failed post-switch check', Unknown: 'an unknown receipt' } as const
test.each(Object.values(Fault))('the new selection and prior hold survive %s', async (fault) => {
  const app = await beforeLibrary()
  const { fs, session, disk, generation, platform } = app
  const open = fs.root
  let switched = false
  intercept(fs, (root) => {
    const replace = root.replaceSymlink.bind(root)
    const inspect = root.stat.bind(root)
    root.replaceSymlink = async (...args) => {
      if (fault === Fault.Stat) await replaceGrep(app)
      const result = await replace(...args)
      switched = true
      return result
    }
    root.stat = async (path, options) => {
      if (switched && fault === Fault.Stat && path === imagePath(generation))
        throw new Error('check failed')
      return inspect(path, options)
    }
    if (switched && fault === Fault.Unknown)
      root.reconcile = async () => ({ status: 'unknown', reason: 'unavailable' })
  })
  const result = await session.installProgram(PYTHON).catch((error: unknown) => error)
  if (fault === Fault.Stat) expect(result).toEqual(new Error('check failed'))
  else expect(result).toBeUndefined()
  fs.root = open
  const after = await session.status()
  expect(after.generation).not.toBe(generation)
  await rooted(await disk, async (root) => {
    expect((await selection(root)).id).toBe(after.generation)
    expect(Boolean(await stat(root, JOURNAL))).toBe(fault === Fault.Stat)
    expect(await stat(root, imagePath(generation))).toBeDefined()
  })
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, FAILED)
  await session.installProgram(PYTHON)
  await session.close()
  await session.open()
  expect(await session.status()).toMatchObject({ generation: after.generation, held: [generation] })
  if (fault === Fault.Stat) expect(await session.cleanImages(async () => false)).toBe(false)
  expect(await session.cleanImages(async () => true)).toBe(true)
  expect((await session.status()).held).toEqual([])
  expect(await rooted(await disk, (root) => stat(root, imagePath(generation)))).toBeUndefined()
  await session.close()
})
