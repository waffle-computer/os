import { resolveObjectURL } from 'node:buffer'
import { expect, test } from 'bun:test'
import { saveFile } from '../../../src/desktop/files/save'
import type { ProduceFile } from '../../../src/session/home/transfer'
import { installPageGlobals } from '../fixtures/page-globals'
import { Site } from '../site'

const bytes = Uint8Array.of(0, 255)
const produce: ProduceFile = async (write) => {
  await write(bytes)
  await write(bytes)
}

function destination() {
  const chunks: Uint8Array<ArrayBuffer>[] = []
  const events: string[] = []
  const output = {
    async write(chunk: Uint8Array<ArrayBuffer>) {
      events.push('write')
      chunks.push(chunk)
    },
    async close() {
      events.push('close')
    },
    async abort() {
      events.push('abort')
    },
  }
  const handle = {
    createWritable: async () => output,
    getFile: async () => new File(chunks, 'guest.html', { type: 'text/html' }),
  }
  return { output, handle, events }
}

test('the click opens the picker immediately and each write finishes before the producer continues', async () => {
  const { output, handle, events } = destination()
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const write = output.write
  output.write = async (chunk) => {
    await write(chunk)
    started.resolve()
    await resume.promise
  }
  const showSaveFilePicker = async ({ suggestedName }: { suggestedName: string }) => {
    events.push(suggestedName)
    return handle
  }
  installPageGlobals({ window: { showSaveFilePicker } })
  const save = saveFile('a.bin', produce, new AbortController().signal)
  expect(events).toEqual(['a.bin'])
  await started.promise
  expect(events).toEqual(['a.bin', 'write'])
  resume.resolve()
  expect(await save).toBeUndefined()
  expect(events).toEqual(['a.bin', 'write', 'write', 'close'])
})

test('aborting an open picker retires the save and ignores a late selection', async () => {
  const { handle, events } = destination()
  const selection = Promise.withResolvers<typeof handle>()
  installPageGlobals({ window: { showSaveFilePicker: () => selection.promise } })
  const controller = new AbortController()
  const save = saveFile('a', produce, controller.signal)
  controller.abort()
  await expect(save).rejects.toBe(controller.signal.reason)
  selection.resolve(handle)
  await selection.promise
  expect(events).toEqual([])
})

function storage() {
  const site = new Site()
  const entries = new Map<string, ReturnType<typeof destination>>()
  const directory = {
    keys: () => entries.keys(),
    async getFileHandle(id: string) {
      const entry = destination()
      entries.set(id, entry)
      return entry.handle
    },
    async removeEntry(id: string) {
      expect(entries.delete(id)).toBe(true)
    },
  }
  const storage = {
    getDirectory: async () => ({ getDirectoryHandle: async () => directory }),
    estimate: async () => ({ quota: 100, usage: 0 }),
  }
  installPageGlobals({ window: {}, navigator: { storage, locks: site.host.locks } })
  return { entries, storage, site }
}

test('a new save reaps abandoned files but keeps active writes and live binary links until dismissal', async () => {
  const { entries, site } = storage()
  entries.set('abandoned', destination())
  const { signal } = new AbortController()
  const writing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const slow: ProduceFile = async (write) => {
    writing.resolve()
    await resume.promise
    await write(bytes)
  }
  const pending = saveFile('guest.html', slow, signal)
  await writing.promise
  expect(entries.has('abandoned')).toBe(false)
  const second = (await saveFile('guest.html', produce, signal))!
  expect(entries.size).toBe(2)
  resume.resolve()
  const first = (await pending)!
  const third = (await saveFile('guest.html', produce, signal))!
  expect(entries.size).toBe(3)
  expect(entries.has('guest.html')).toBe(false)
  const blob = resolveObjectURL(second.url)!
  expect(blob.type).toBe('application/octet-stream')
  expect(await blob.bytes()).toEqual(Uint8Array.of(0, 255, 0, 255))
  await Promise.all([second.dispose(), second.dispose()])
  expect(resolveObjectURL(second.url)).toBeUndefined()
  expect(entries.size).toBe(2)
  await Promise.all([first.dispose(), third.dispose()])
  expect(entries.size).toBe(0)
  await site.released()
})

test.each([
  ['stale', 7, 7],
  ['shrinking', 0, 9],
] as const)(
  'a %s space estimate stops the write before exceeding quota',
  async (_, first, next) => {
    const { entries, storage: manager, site } = storage()
    let usage: number = first
    manager.estimate = async () => ({ quota: 10, usage })
    const fill: ProduceFile = async (write) => {
      await write(bytes)
      usage = next
      await write(bytes)
    }
    const save = saveFile('a', fill, new AbortController().signal)
    await expect(save).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(entries.size).toBe(0)
    await site.released()
  },
)

test('failure to obtain the completed file removes it and releases its lock', async () => {
  const { entries, site } = storage()
  const failure = new Error('File unavailable')
  const fail: ProduceFile = async (write) => {
    const { handle } = entries.values().next().value!
    handle.getFile = () => Promise.reject(failure)
    await write(bytes)
  }
  await expect(saveFile('a', fail, new AbortController().signal)).rejects.toBe(failure)
  expect(entries.size).toBe(0)
  await site.released()
})

test('cancellation frees the producer during a blocked write and discards the partial file', async () => {
  const { entries, site } = storage()
  const controller = new AbortController()
  const stalled = Promise.withResolvers<void>()
  const writing = Promise.withResolvers<void>()
  const partial: ProduceFile = async (write) => {
    const entry = entries.values().next().value!
    entry.output.write = () => {
      writing.resolve()
      return stalled.promise
    }
    await write(bytes)
  }
  const save = saveFile('a', partial, controller.signal)
  await writing.promise
  const { events } = entries.values().next().value!
  controller.abort()
  await expect(save).rejects.toBe(controller.signal.reason)
  expect(events).toEqual(['abort'])
  expect(entries.size).toBe(0)
  stalled.resolve()
  await site.released()
})

test('a source failure aborts the chosen destination without closing it', async () => {
  const { events, handle } = destination()
  installPageGlobals({ window: { showSaveFilePicker: async () => handle } })
  const stale = new Error('File changed')
  const fail: ProduceFile = async (write) => {
    await write(bytes)
    throw stale
  }
  await expect(saveFile('a', fail, new AbortController().signal)).rejects.toBe(stale)
  expect(events).toEqual(['write', 'abort'])
})
