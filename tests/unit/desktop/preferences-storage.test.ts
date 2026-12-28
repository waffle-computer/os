import { resolveObjectURL } from 'node:buffer'
import { expect, test } from 'bun:test'
import { Settings, themes } from '../../../src/desktop/preferences'
import { LayoutMode } from '../../../src/wm/contract'
import { installPageGlobals } from '../fixtures/page-globals'

const [tokyo, forest] = themes

function preferences() {
  let json: string | null = null
  return {
    getItem: () => json,
    setItem(_key: string, value: string) {
      json = value
    },
  }
}

function holdLock() {
  const gate = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  const locks = {
    async request(_key: string, { signal }: LockOptions, run: () => unknown) {
      requested.resolve()
      await gate.promise
      signal?.throwIfAborted()
      return run()
    },
  }
  installPageGlobals({ navigator: { locks } })
  return { requested: requested.promise, release: gate.resolve }
}

test('a visible control edit survives immediate disposal and merges at lock acquisition', async () => {
  const storage = preferences()
  const { requested, release } = holdLock()
  const settings = new Settings({ storage })
  const visible = Promise.withResolvers<void>()
  settings.follow(({ font }) => {
    if (font !== 22) return
    settings.dispose()
    visible.resolve()
  })
  settings.update({ font: 22 })
  await requested
  expect(settings.snapshot().font).toBe(15)
  const wall = forest!.wallpapers[1]!
  storage.setItem('', JSON.stringify({ theme: forest!.key, wall: wall.key, opacity: 67 }))
  release()
  await visible.promise
  const next = new Settings({ storage })
  expect(next.snapshot()).toMatchObject({ theme: forest, wall, opacity: 67, font: 22 })
  next.dispose()
})

test('layout, individual controls and appearance preserve independent changes on other desktops', async () => {
  const storage = preferences()
  const a = new Settings({ storage })
  const b = new Settings({ storage })
  a.update({ font: 21, motion: false })
  b.update({ opacity: 63, font: NaN })
  a.observeLayout(LayoutMode.Scrolling)
  await b.chooseTheme(forest!)
  await b.chooseWallpaper(forest!.wallpapers[1]!)
  a.update({ clock24: false })
  const next = new Settings({ storage })
  expect(next.snapshot()).toMatchObject({
    theme: forest,
    wall: forest!.wallpapers[1],
    font: 21,
    motion: false,
    opacity: 63,
    layout: LayoutMode.Scrolling,
    clock24: false,
  })
  a.dispose()
  b.dispose()
  next.dispose()
})

test('a denied storage read cannot overwrite an unknown selection', async () => {
  const storage = preferences()
  storage.setItem('', 'untouched')
  const settings = new Settings({
    storage: {
      ...storage,
      getItem() {
        throw new Error('Denied')
      },
    },
  })
  settings.update({ font: 20 })
  await settings.chooseTheme(forest!)
  expect(settings.snapshot()).toMatchObject({ theme: forest, font: 20 })
  expect(storage.getItem()).toBe('untouched')
  settings.dispose()
})

test('null storage leaves local controls usable without writing to global storage', async () => {
  const storage = preferences()
  installPageGlobals({ localStorage: storage })
  const settings = new Settings({ storage: null })
  settings.update({ blur: 6 })
  await settings.chooseTheme(forest!)
  expect(settings.snapshot()).toMatchObject({ theme: forest, blur: 6 })
  expect(storage.getItem()).toBeNull()
  settings.dispose()
})

test('a malformed image ID cannot address a cache entry', async () => {
  const storage = preferences()
  storage.setItem('', JSON.stringify({ image: '../unrelated', wall: 'custom' }))
  const reads: string[] = []
  const settings = new Settings({
    storage,
    images: {
      async read(id) {
        reads.push(id)
        return undefined
      },
      async write() {},
      async remove() {},
    },
  })
  await settings.ready
  expect(reads).toEqual([])
  expect(settings.snapshot().wall).toBe(tokyo.wallpapers[0])
  settings.dispose()
})

test('the browser store writes immutable cache entries and deletes only the displaced ID', async () => {
  const storage = preferences()
  const entries = new Map<string, Response>()
  const deleted = Promise.withResolvers<string>()
  const cache = {
    async put(path: string, response: Response) {
      entries.set(path, response)
    },
    async delete(path: string) {
      deleted.resolve(path)
      return entries.delete(path)
    },
  }
  installPageGlobals({
    caches: {
      open: async () => cache,
      match: async (path: string) => entries.get(path)?.clone(),
    },
  })
  const settings = new Settings({ storage, load: async () => {} })
  const upload = (value: string) =>
    settings.addWallpaper(new File([value], 'photo.webp', { type: 'image/webp' }))
  await upload('first')
  const [first] = entries.keys()
  expect(first).toEndWith('/' + JSON.parse(storage.getItem()!).image)
  await upload('second')
  expect(await deleted.promise).toBe(first!)
  expect(entries.has(first!)).toBe(false)
  expect(entries.size).toBe(1)
  settings.dispose()
  const next = new Settings({ storage, load: async () => {} })
  await next.ready
  const { custom, wall } = next.snapshot()
  expect(wall).toBe(custom!)
  expect(await resolveObjectURL(wall.url)?.text()).toBe('second')
  next.dispose()
})

test('disposal while a completed upload awaits the lock leaves the old pointer intact', async () => {
  const storage = preferences()
  const saved = JSON.stringify({ theme: forest!.key, wall: forest!.wallpapers[0].key })
  storage.setItem('', saved)
  const { requested, release } = holdLock()
  const removed = Promise.withResolvers<string>()
  let staged = ''
  const settings = new Settings({
    storage,
    images: {
      read: async () => undefined,
      async write(_blob, id) {
        staged = id
      },
      async remove(id) {
        removed.resolve(id)
      },
    },
    load: async () => {},
  })
  const upload = settings.addWallpaper(new File(['photo'], 'photo.webp', { type: 'image/webp' }))
  await requested
  settings.dispose()
  release()
  await upload
  expect(await removed.promise).toBe(staged)
  expect(storage.getItem()).toBe(saved)
})

test('an unversioned selection falls back without reading or deleting the old cache slot', async () => {
  const storage = preferences()
  storage.setItem('', JSON.stringify({ theme: forest!.key, wall: 'custom', font: 21 }))
  const access: string[] = []
  installPageGlobals({
    caches: {
      async match(path: string) {
        access.push(path)
        return new Response(new Blob(['unverified'], { type: 'image/webp' }))
      },
      async open(name: string) {
        access.push(name)
        throw new Error('Unexpected cache operation')
      },
    },
  })
  const requests: string[] = []
  const settings = new Settings({
    storage,
    async load(url) {
      requests.push(url)
    },
  })
  await settings.ready
  const [fallback] = forest!.wallpapers
  expect(access).toEqual([])
  expect(requests).toEqual([fallback.url])
  expect(settings.snapshot().custom).toBeUndefined()
  expect(JSON.parse(storage.getItem()!)).toMatchObject({
    theme: forest!.key,
    wall: fallback.key,
    font: 21,
  })
  settings.dispose()
})
