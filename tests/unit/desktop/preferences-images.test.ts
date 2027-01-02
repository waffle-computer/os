import { resolveObjectURL } from 'node:buffer'
import { expect, test } from 'bun:test'
import { Settings, themes } from '../../../src/desktop/preferences'

const [tokyo, forest] = themes

function fixture() {
  let saved: string | null = null
  const entries = new Map<string, Blob>()
  const images = {
    read: (id: string) => Promise.resolve(entries.get(id)),
    async write(blob: Blob, id: string) {
      entries.set(id, blob)
    },
    async remove(id: string) {
      entries.delete(id)
    },
  }
  const storage = {
    getItem: () => saved,
    setItem(_key: string, value: string) {
      saved = value
    },
  }
  const load = () => Promise.resolve()
  const current = () => (saved === null ? undefined : entries.get(JSON.parse(saved).image))
  return { storage, images, load, current, entries }
}

function photo() {
  const file = Bun.file(new URL(tokyo.wallpapers[0].thumbnail))
  return new File([file], 'photo.webp', { type: 'image/webp' })
}

async function expectReopenedWallpaper(options: ReturnType<typeof fixture>, expected: Blob) {
  const reopened = new Settings(options)
  try {
    await reopened.ready
    const image = resolveObjectURL(reopened.snapshot().wall.url)
    expect(await image?.bytes()).toEqual(await expected.bytes())
  } finally {
    reopened.dispose()
  }
}

test('a local image survives reload, can be reselected and releases its URL on replacement and disposal', async () => {
  const options = fixture()
  const settings = new Settings(options)
  await settings.addWallpaper(photo())
  const { wall } = settings.snapshot()
  expect(wall).toBe(settings.snapshot().custom!)
  expect(resolveObjectURL(wall.url)).toBeDefined()
  expect(options.storage.getItem()).not.toContain('blob:')
  settings.dispose()
  expect(resolveObjectURL(wall.url)).toBeUndefined()
  const restored = new Settings(options)
  restored.update({ font: 17 })
  await restored.ready
  const selected = restored.snapshot().wall
  expect(selected.key).toBe(wall.key)
  expect(selected.url).not.toBe(wall.url)
  await restored.chooseTheme(forest!)
  expect(restored.snapshot().wall).toBe(forest!.wallpapers[0])
  await restored.chooseWallpaper(selected)
  expect(restored.snapshot().theme).toBe(forest!)
  await restored.addWallpaper(photo())
  expect(resolveObjectURL(selected.url)).toBeUndefined()
  restored.dispose()
})

test('a delayed local read restores the gallery entry without undoing a later theme choice', async () => {
  const options = fixture()
  const first = new Settings(options)
  await first.addWallpaper(photo())
  first.dispose()
  const pending = Promise.withResolvers<Blob>()
  options.images.read = () => pending.promise
  const next = new Settings(options)
  await next.chooseTheme(forest!)
  await next.ready
  expect(next.snapshot().custom).toBeUndefined()
  const imported = Promise.withResolvers<void>()
  next.follow(({ custom }) => {
    if (custom) imported.resolve()
  })
  pending.resolve(photo())
  await imported.promise
  expect(next.snapshot().wall).toBe(forest!.wallpapers[0])
  expect(next.snapshot().custom).toBeDefined()
  next.dispose()
})

test('a file must be a supported, decodable image before it can become a wallpaper', async () => {
  const options = fixture()
  let attempted = ''
  const settings = new Settings({
    ...options,
    load: async (url) => {
      if (url === tokyo.wallpapers[0].url) return
      attempted = url
      throw new Error('Decode failed')
    },
  })
  const script = new File(['bad'], 'evil.svg', { type: 'image/svg+xml' })
  await expect(settings.addWallpaper(script)).rejects.toThrow('Choose')
  expect(attempted).toBe('')
  await expect(settings.addWallpaper(photo())).rejects.toThrow('Decode failed')
  expect(attempted).toStartWith('blob:')
  expect(resolveObjectURL(attempted)).toBeUndefined()
  expect(settings.snapshot().wall).toBe(tokyo.wallpapers[0])
  expect(options.current()).toBeUndefined()
  settings.dispose()
})

test('superseded image decoding neither writes the file nor leaks its object URL', async () => {
  const options = fixture()
  let url = ''
  const pending = Promise.withResolvers<void>()
  const settings = new Settings({
    ...options,
    load: (value) => {
      url = value
      return pending.promise
    },
  })
  const uploading = settings.addWallpaper(photo())
  const choice = settings.chooseTheme(tokyo)
  pending.resolve()
  await Promise.all([uploading, choice])
  expect(resolveObjectURL(url)).toBeUndefined()
  expect(settings.snapshot().custom).toBeUndefined()
  expect(options.current()).toBeUndefined()
  settings.dispose()
})

test('denied image storage leaves the previous image and saved preference intact', async () => {
  const options = fixture()
  const settings = new Settings(options)
  await settings.addWallpaper(photo())
  const previous = settings.snapshot()
  const saved = options.storage.getItem()
  options.images.write = () => Promise.reject(new Error('Quota exceeded'))
  await expect(settings.addWallpaper(photo())).rejects.toThrow('Quota exceeded')
  expect(settings.snapshot()).toBe(previous)
  expect(resolveObjectURL(previous.wall.url)).toBeDefined()
  expect(options.storage.getItem()).toBe(saved)
  settings.dispose()
})

test('a newer upload stays selected after a slow write finishes', async () => {
  const options = fixture()
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const first = photo()
  const second = photo()
  const write = options.images.write
  options.images.write = async (blob, id) => {
    if (blob === first) {
      started.resolve()
      await gate.promise
    }
    await write(blob, id)
  }
  const settings = new Settings(options)
  const pending = settings.addWallpaper(first)
  await started.promise
  const newer = settings.addWallpaper(second)
  gate.resolve()
  await Promise.all([pending, newer])
  expect(options.current()).toBe(second)
  expect(settings.snapshot().wall).toBe(settings.snapshot().custom!)
  settings.dispose()
})

test('reselecting the current image while a replacement writes keeps the original on reload', async () => {
  const options = fixture()
  const first = photo()
  const next = new File([Bun.file(new URL(forest!.wallpapers[0].thumbnail))], 'next.webp', {
    type: 'image/webp',
  })
  const settings = new Settings(options)
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const write = options.images.write
  options.images.write = async (blob, id) => {
    if (blob === next) {
      started.resolve()
      await finish.promise
    }
    await write(blob, id)
  }
  try {
    await settings.addWallpaper(first)
    const original = settings.snapshot().wall
    const replacing = settings.addWallpaper(next)
    await started.promise
    await settings.chooseWallpaper(original)
    finish.resolve()
    await replacing
    expect(settings.snapshot().wall).toBe(original)
  } finally {
    finish.resolve()
    settings.dispose()
  }
  const restored = new Settings(options)
  try {
    await restored.ready
    expect(resolveObjectURL(restored.snapshot().wall.url)?.size).toBe(first.size)
  } finally {
    restored.dispose()
  }
})

test('updating the font in another tab preserves a newer theme', async () => {
  const options = fixture()
  const first = new Settings(options)
  const second = new Settings(options)
  try {
    await Promise.all([first.ready, second.ready])
    await first.chooseTheme(forest!)
    second.update({ font: 22 })
  } finally {
    first.dispose()
    second.dispose()
  }
  const restored = new Settings(options)
  try {
    await restored.ready
    expect(restored.snapshot().font).toBe(22)
    expect(restored.snapshot().theme.key).toBe(forest!.key)
  } finally {
    restored.dispose()
  }
})

function holdWrite(options: ReturnType<typeof fixture>, held: Blob) {
  const started = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const removed = Promise.withResolvers<void>()
  const { write, remove } = options.images
  options.images.write = async (blob, id) => {
    if (blob === held) {
      started.resolve(id)
      await release.promise
    }
    await write(blob, id)
  }
  options.images.remove = async (id) => {
    const candidate = options.entries.get(id)
    await remove(id)
    if (candidate === held) removed.resolve()
  }
  return { started: started.promise, release: release.resolve, removed: removed.promise }
}

test.each([true, false])(
  'a late write cannot replace a newer tab or delete its image (disposed=%p)',
  async (dispose) => {
    const options = fixture()
    const first = new Settings(options)
    await first.addWallpaper(photo())
    const pending = photo()
    const hold = holdWrite(options, pending)
    const upload = first.addWallpaper(pending)
    const id = await hold.started
    if (dispose) {
      first.dispose()
      await upload
    }
    const replacement = new Settings(options)
    await replacement.ready
    const winner = new File([Bun.file(new URL(forest!.wallpapers[0].thumbnail))], 'winner.webp', {
      type: 'image/webp',
    })
    await replacement.addWallpaper(winner)
    const saved = options.storage.getItem()
    expect(options.current()).toBe(winner)
    hold.release()
    if (!dispose) await expect(upload).rejects.toThrow('Could not save')
    await hold.removed
    expect(options.storage.getItem()).toBe(saved)
    expect(options.entries.has(id)).toBe(false)
    expect(Array.from(options.entries.values())).toEqual([winner])
    first.dispose()
    replacement.dispose()
    await expectReopenedWallpaper(options, winner)
  },
)

test('a tab reselecting an old photo publishes fresh bytes without reviving a retired ID', async () => {
  const options = fixture()
  const a = new Settings(options)
  const first = photo()
  await a.addWallpaper(first)
  const original = a.snapshot().wall
  const [retired] = options.entries.keys()
  const b = new Settings(options)
  await b.ready
  await b.addWallpaper(photo())
  expect(options.entries.has(retired!)).toBe(false)
  await a.chooseWallpaper(original)
  expect(options.current()).toBe(first)
  expect(options.entries.has(retired!)).toBe(false)
  expect(options.entries.size).toBe(1)
  a.dispose()
  b.dispose()
})

test('a rejected cache read displays the default and retries the saved photo on reload', async () => {
  const options = fixture()
  const first = new Settings(options)
  const image = photo()
  await first.addWallpaper(image)
  first.dispose()
  const saved = options.storage.getItem()
  const offline = new Settings({
    ...options,
    images: { ...options.images, read: () => Promise.reject(new Error('Unavailable')) },
  })
  await offline.ready
  expect(offline.snapshot().wall).toBe(tokyo.wallpapers[0])
  offline.dispose()
  expect(options.storage.getItem()).toBe(saved)
  await expectReopenedWallpaper(options, image)
})

test('reselecting a cached photo reports a denied save and keeps the built-in selected', async () => {
  const options = fixture()
  const settings = new Settings(options)
  const image = photo()
  await settings.addWallpaper(image)
  const custom = settings.snapshot().wall
  await settings.chooseTheme(forest!)
  const previous = settings.snapshot()
  options.storage.setItem = () => {
    throw new Error('Quota')
  }
  await expect(settings.chooseWallpaper(custom)).rejects.toThrow('Could not save')
  expect(settings.snapshot()).toBe(previous)
  expect(options.current()).toBe(image)
  settings.dispose()
})

test('a denied pointer write discards only the staged image and leaves the live selection intact', async () => {
  const options = fixture()
  const settings = new Settings(options)
  const first = photo()
  await settings.addWallpaper(first)
  const previous = settings.snapshot()
  const saved = options.storage.getItem()
  options.storage.setItem = () => {
    throw new Error('Quota')
  }
  await expect(settings.addWallpaper(photo())).rejects.toThrow('Could not save')
  expect(settings.snapshot()).toBe(previous)
  expect(options.storage.getItem()).toBe(saved)
  expect(options.current()).toBe(first)
  expect(options.entries.size).toBe(1)
  settings.dispose()
})

test('cleanup denial cannot roll back a published version or block the next upload', async () => {
  const options = fixture()
  options.images.remove = () => Promise.reject(new Error('Denied'))
  const settings = new Settings(options)
  await settings.addWallpaper(photo())
  const winner = new File([Bun.file(new URL(forest!.wallpapers[0].thumbnail))], 'winner.webp', {
    type: 'image/webp',
  })
  await settings.addWallpaper(winner)
  expect(options.current()).toBe(winner)
  settings.dispose()
  await expectReopenedWallpaper(options, winner)
})

test('a late custom restore or fallback cannot republish the previous tab’s appearance', async () => {
  const options = fixture()
  const first = new Settings(options)
  await first.addWallpaper(photo())
  const pending = Promise.withResolvers<Blob | undefined>()
  const second = new Settings({
    ...options,
    images: { ...options.images, read: () => pending.promise },
  })
  await first.chooseTheme(forest!)
  await first.chooseWallpaper(forest!.wallpapers[1]!)
  const saved = options.storage.getItem()
  pending.resolve(undefined)
  await second.ready
  expect(options.storage.getItem()).toBe(saved)
  second.update({ font: 22 })
  const reloaded = new Settings(options)
  await reloaded.ready
  expect(reloaded.snapshot()).toMatchObject({
    theme: forest,
    wall: forest!.wallpapers[1],
    font: 22,
  })
  first.dispose()
  second.dispose()
  reloaded.dispose()
})

test('a newer built-in choice survives another tab’s delayed upload and reload', async () => {
  const options = fixture()
  const first = new Settings(options)
  const original = photo()
  await first.addWallpaper(original)
  const second = new Settings(options)
  await second.ready
  const pending = photo()
  const hold = holdWrite(options, pending)
  const upload = first.addWallpaper(pending)
  await hold.started
  const chosen = tokyo.wallpapers[1]!
  await second.chooseWallpaper(chosen)
  const saved = options.storage.getItem()
  hold.release()
  await expect(upload).rejects.toThrow('Another tab changed it')
  await hold.removed
  expect(options.storage.getItem()).toBe(saved)
  expect(options.entries.size).toBe(1)
  expect(options.current()).toBe(original)
  expect(first.snapshot().wall).toBe(first.snapshot().custom!)
  first.dispose()
  second.dispose()
  const reopened = new Settings(options)
  await reopened.ready
  expect(reopened.snapshot().wall).toBe(chosen)
  reopened.dispose()
})

test('a late successful restore and font edit preserve another tab’s theme and new image', async () => {
  const options = fixture()
  const second = new Settings(options)
  const original = photo()
  await second.addWallpaper(original)
  const read = Promise.withResolvers<Blob>()
  const first = new Settings({
    ...options,
    images: { ...options.images, read: () => read.promise },
  })
  await second.chooseTheme(forest!)
  const winner = new File([Bun.file(new URL(forest!.wallpapers[0].thumbnail))], 'winner.webp', {
    type: 'image/webp',
  })
  await second.addWallpaper(winner)
  const saved = options.storage.getItem()
  read.resolve(original)
  await first.ready
  expect(await resolveObjectURL(first.snapshot().wall.url)?.bytes()).toEqual(await original.bytes())
  expect(options.storage.getItem()).toBe(saved)
  const applied = Promise.withResolvers<void>()
  first.follow(({ font }) => {
    if (font === 22) applied.resolve()
  })
  first.update({ font: 22 })
  await applied.promise
  first.dispose()
  second.dispose()
  const reopened = new Settings(options)
  await reopened.ready
  const { wall, theme, font } = reopened.snapshot()
  expect(theme).toBe(forest!)
  expect(font).toBe(22)
  expect(await resolveObjectURL(wall.url)?.bytes()).toEqual(await winner.bytes())
  expect(options.entries.size).toBe(1)
  expect(options.current()).toBe(winner)
  reopened.dispose()
})

test('joining a slow restore cannot overwrite a later deliberate choice in another tab', async () => {
  const options = fixture()
  const second = new Settings(options)
  const selected = tokyo.wallpapers[1]!
  await second.chooseWallpaper(selected)
  const pending = Promise.withResolvers<void>()
  const first = new Settings({ ...options, load: () => pending.promise })
  const pick = first.chooseWallpaper(selected)
  await second.chooseTheme(forest!)
  pending.resolve()
  await expect(pick).rejects.toThrow('Another tab changed it')
  await first.ready
  first.dispose()
  second.dispose()
  const next = new Settings(options)
  await next.ready
  expect(next.snapshot().theme).toBe(forest!)
  next.dispose()
})

test('a newer choice to return to the original wallpaper retires a queued upload', async () => {
  const options = fixture()
  const first = new Settings(options)
  const second = new Settings(options)
  await Promise.all([first.ready, second.ready])
  const pending = photo()
  const hold = holdWrite(options, pending)
  const upload = first.addWallpaper(pending)
  await hold.started
  await second.chooseWallpaper(tokyo.wallpapers[1]!)
  await second.chooseWallpaper(tokyo.wallpapers[0])
  hold.release()
  await expect(upload).rejects.toThrow('Another tab changed it')
  await hold.removed
  expect(options.entries.size).toBe(0)
  first.dispose()
  second.dispose()
  const next = new Settings(options)
  await next.ready
  expect(next.snapshot().wall).toBe(tokyo.wallpapers[0])
  next.dispose()
})
