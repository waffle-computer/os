import { expect, test } from 'bun:test'
import { FilesModel } from '../../../src/desktop/files/model'
import { type FileEntry, HOME_PATH, Kind } from '../../../src/session/home/files'

function entry(name: string): FileEntry {
  return { name, path: '~/docs/' + name, kind: Kind.File, ino: 2n }
}

/** Hold individual subdirectory reads while the current folder keeps refreshing. */
async function fixture() {
  const closed = Promise.withResolvers<void>()
  const folder = { name: 'docs', path: '~/docs', kind: Kind.Directory, ino: 1n }
  const reads: PromiseWithResolvers<FileEntry[]>[] = []
  let started = Promise.withResolvers<void>()
  let changed!: () => void
  const model = await FilesModel.create({
    kind: async () => Kind.Directory,
    async list(path) {
      if (path === HOME_PATH) return [folder]
      const read = Promise.withResolvers<FileEntry[]>()
      reads.push(read)
      started.resolve()
      return read.promise
    },
    watch(notify) {
      changed = notify
      return closed.promise
    },
    async removeFile() {},
    async read() {
      return ''
    },
    async dispose() {
      closed.resolve()
    },
  })
  const results: (string[] | undefined)[] = []
  const follow = () => model.followSearch((files) => results.push(files?.map((file) => file.name)))
  async function scan() {
    const done = model.search()
    await started.promise
    started = Promise.withResolvers<void>()
    const read = reads.at(-1)!
    return {
      async finish(name: string) {
        read.resolve([entry(name)])
        await done
      },
      async fail() {
        read.reject(new Error('replaced while reading'))
        await done.catch(() => {})
      },
    }
  }
  return { model, follow, scan, changed, results, reads }
}

test('a newer Home scan wins even when superseded reads succeed or fail later', async () => {
  const { model, follow, scan, changed, results } = await fixture()
  try {
    const stop = follow()
    const initial = await scan()
    changed()
    const second = await scan()
    changed()
    const latest = await scan()
    await latest.finish('current')
    await initial.finish('gone')
    await second.fail()
    expect(results).toEqual([['docs', 'current']])
    changed()
    await (await scan()).fail()
    expect(results.at(-1)).toBeUndefined()
    changed()
    await (await scan()).finish('recovered')
    expect(results.at(-1)).toEqual(['docs', 'recovered'])
    stop()
  } finally {
    await model.dispose()
  }
})

test('only open searches receive results and folder controls never start a new scan', async () => {
  const { model, follow, scan, changed, reads, results } = await fixture()
  try {
    const stop = follow()
    const initial = await scan()
    stop()
    changed()
    await initial.finish('late')
    expect(results).toEqual([])
    expect(reads).toHaveLength(1)
    follow()
    await (await scan()).finish('fresh')
    model.setFilter('docs')
    model.clearError()
    expect(results).toEqual([['docs', 'fresh']])
    changed()
    const pending = await scan()
    await model.dispose()
    await pending.finish('retired')
    expect(results).toEqual([['docs', 'fresh'], []])
  } finally {
    await model.dispose()
  }
})

test('a burst shares one scan and closing the last search stops the walk at the pending folder', async () => {
  const { model, follow, scan, changed, reads, results } = await fixture()
  try {
    const first = follow()
    const second = follow()
    changed()
    changed()
    await scan()
    expect(reads).toHaveLength(1)
    const pending = model.search()
    first()
    second()
    reads[0]!.resolve([{ ...entry('nested'), kind: Kind.Directory }])
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(reads).toHaveLength(1)
    expect(results).toEqual([])
  } finally {
    await model.dispose()
  }
})
