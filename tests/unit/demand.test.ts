import { expect, spyOn, test } from 'bun:test'
import type { PendingFile } from '@waffle-os/runtime'
import { imagePath } from '../../src/session/catalog'
import { encode, rooted } from '../../src/session/disk'
import { LINE_EDITOR_READS } from '../../src/session/shell-startup'
import { programs } from './fixtures/pending'
import { intercept } from './fixtures/publication'

const names = ['grep', 'head', 'jq', 'sort', 'tail', 'cut', 'dd', 'env', 'date']

function downloads() {
  const gates = new Map(
    names.map((name) => [
      'data:,' + name,
      { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() },
    ]),
  )
  const native = globalThis.fetch
  const fetch = async (...args: Parameters<typeof native>) => {
    if (typeof args[0] !== 'string') return native(...args)
    const gate = gates.get(args[0])
    gate?.started.resolve()
    await gate?.release.promise
    return native(...args)
  }
  const spy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(fetch, { preconnect: native.preconnect }),
  )
  return {
    async verify(name: string, next: string) {
      // The next download takes this slot only after verification has finished.
      gates.get('data:,' + name)!.release.resolve()
      await gates.get('data:,' + next)!.started.promise
    },
    release() {
      for (const gate of gates.values()) gate.release.resolve()
      spy.mockRestore()
    },
  }
}

async function inventory(
  { session, disk, platform }: ReturnType<typeof programs>,
  identities: Map<bigint, string>,
) {
  const base = imagePath((await session.status()).generation)
  return rooted(await disk, async (root) => {
    const result = new Map<string, PendingFile>()
    for (const unit of platform.image.units) {
      const file = await root.stat(base + unit.file.path)
      identities.set(file.ino, unit.name)
      result.set(unit.name, { ...file, sha256: unit.file.sha256 })
    }
    return result
  })
}

async function setup(failFirst = false) {
  const app = programs(...names)
  const { session, fs, platform, pendingCalls } = app
  if (failFirst) {
    for (const unit of platform.image.units.slice(0, 2)) unit.family = 'pair'
  }
  const network = downloads()
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const order: string[] = []
  const identities = new Map<bigint, string>()
  intercept(fs, (root) => {
    const fill = root.fillPending.bind(root)
    root.fillPending = async (file, stage, options) => {
      order.push(identities.get(file.ino)!)
      entered.resolve()
      await held.promise
      if (failFirst && order.length === 1) throw new Error('fill failed')
      return fill(file, stage, options)
    }
  })
  async function close() {
    held.resolve()
    network.release()
    await session.close()
  }
  try {
    await session.open()
    app.boots[0]!.consoleHandle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
    await session.console.ready
    const files = await inventory(app, identities)
    await network.verify('grep', 'tail')
    await entered.promise
    await network.verify('head', 'cut')
    return {
      order,
      session,
      verify: network.verify,
      request(name: string, signal = new AbortController().signal) {
        return pendingCalls[0]!.handler(files.get(name)!, signal)
      },
      release: held.resolve,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

test.each(['before', 'after'])(
  'request %s verification passes a ready background fill',
  async (when) => {
    const app = await setup()
    try {
      const early = when === 'before' ? app.request('jq') : undefined
      await app.verify('jq', 'dd')
      const wanted = early ?? app.request('jq')
      expect(app.order).toEqual(['grep'])
      app.release()
      await wanted
      expect(app.order.slice(0, 2)).toEqual(['grep', 'jq'])
    } finally {
      await app.close()
    }
  },
)

test('concurrent demand keeps request order, gives back a turn and shares one fill', async () => {
  const app = await setup()
  try {
    await app.verify('jq', 'dd')
    await app.verify('sort', 'env')
    const cancel = new AbortController()
    const first = app.request('sort')
    const duplicate = app.request('sort', cancel.signal)
    const second = app.request('jq')
    cancel.abort(new Error('interrupted'))
    await expect(duplicate).rejects.toThrow('interrupted')
    app.release()
    await Promise.all([first, second])
    expect(app.order).toEqual(['grep', 'sort', 'head', 'jq'])
  } finally {
    await app.close()
  }
})

test('a cancelled request leaves the verified download in its original place', async () => {
  const app = await setup()
  try {
    await app.verify('jq', 'dd')
    await app.verify('sort', 'env')
    const cancel = new AbortController()
    const request = app.request('sort', cancel.signal)
    cancel.abort(new Error('interrupted'))
    await expect(request).rejects.toThrow('interrupted')
    const wanted = app.request('jq')
    app.release()
    await wanted
    expect(app.order.slice(0, 2)).toEqual(['grep', 'jq'])
  } finally {
    await app.close()
  }
})

test('a failed package cannot prefer another member over a waiting guest', async () => {
  const app = await setup(true)
  try {
    await app.verify('jq', 'dd')
    const install = app.session.installProgram('pair').catch((error: unknown) => error)
    const guest = app.request('jq')
    app.release()
    await guest
    expect(String(await install)).toContain('fill failed')
    expect(app.order.slice(0, 2)).toEqual(['grep', 'jq'])
  } finally {
    await app.close()
  }
})

test('a still-downloading request cannot block another ready waiter', async () => {
  const app = await setup()
  try {
    const slow = app.request('sort')
    await app.verify('jq', 'dd')
    const ready = app.request('jq')
    app.release()
    await ready
    await app.verify('sort', 'env')
    await slow
    expect(app.order).toEqual(['grep', 'jq', 'head', 'sort'])
  } finally {
    await app.close()
  }
})
