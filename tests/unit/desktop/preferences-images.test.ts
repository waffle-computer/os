import { resolveObjectURL } from 'node:buffer'
import { expect, test } from 'bun:test'
import { Settings, themes } from '../../../src/desktop/preferences'

const [tokyo, forest] = themes

function fixture() {
  let saved: string | null = null
  let image: Blob | undefined
  const images = {
    read: () => Promise.resolve(image),
    async write(blob: Blob) {
      image = blob
    },
  }
  const storage = {
    getItem: () => saved,
    setItem(_key: string, value: string) {
      saved = value
    },
  }
  const load = () => Promise.resolve()
  return { storage, images, load }
}

function photo() {
  const file = Bun.file(new URL(tokyo.wallpapers[0].thumbnail))
  return new File([file], 'photo.webp', { type: 'image/webp' })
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
  expect(await options.images.read()).toBeUndefined()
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
  expect(await options.images.read()).toBeUndefined()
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
  options.images.write = async (blob) => {
    if (blob === first) {
      started.resolve()
      await gate.promise
    }
    await write(blob)
  }
  const settings = new Settings(options)
  const pending = settings.addWallpaper(first)
  await started.promise
  const newer = settings.addWallpaper(second)
  gate.resolve()
  await Promise.all([pending, newer])
  expect(await options.images.read()).toBe(second)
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
  options.images.write = async (blob) => {
    if (blob === next) {
      started.resolve()
      await finish.promise
    }
    await write(blob)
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
