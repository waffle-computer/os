import { resolveObjectURL } from 'node:buffer'
import { expect, jest, spyOn, test } from 'bun:test'
import { Settings, themes } from '../../../src/desktop/preferences'
import { decode, IMAGE_TIMEOUT_MS, type LoadImage } from '../../../src/desktop/preferences/images'
import { CUSTOM } from '../../../src/desktop/preferences/state'
import { LayoutMode } from '../../../src/wm/contract'
import { installPageGlobals } from '../fixtures/page-globals'
import { FakeDocument } from '../wm/fake-dom'

const [tokyo, forest] = themes
const [fallback, selected] = tokyo.wallpapers

function view() {
  const root = new FakeDocument().createElement('div')
  Object.assign(root.style, { getPropertyPriority: () => '' })
  return {
    root: root as unknown as HTMLElement,
    background: () => root.style.getPropertyValue('--wall'),
  }
}

function start(
  wall: string,
  load?: LoadImage,
  read: () => Promise<Blob | undefined> = async () => undefined,
) {
  const image = crypto.randomUUID()
  let saved = JSON.stringify({ theme: tokyo.key, wall, layout: LayoutMode.Scrolling, image })
  const requests: string[] = []
  const storage = {
    getItem: () => saved,
    setItem(_key: string, value: string) {
      saved = value
    },
  }
  const settings = new Settings({
    storage,
    images: { read, async write() {}, async remove() {} },
    async load(url, signal) {
      requests.push(url)
      await load?.(url, signal)
    },
  })
  const { root, background } = view()
  const detach = settings.bind(root)
  return { settings, storage, requests, background, detach, saved: () => JSON.parse(saved) }
}

function photo() {
  return new File(['photo'], 'photo.webp', { type: 'image/webp' })
}

test('startup decodes only the saved still and the picker loads a full image only on selection', async () => {
  using fetch = spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
  const { settings, requests, background } = start(selected!.key, undefined, async () => photo())
  expect(background()).toBe('var(--background)')
  await settings.ready
  expect(requests).toEqual([selected!.url])
  expect(background()).toContain(selected!.url)
  const { custom } = settings.snapshot()
  expect(custom?.thumbnail).toStartWith('blob:')
  await settings.chooseWallpaper(selected!)
  await settings.chooseWallpaper(custom!)
  await settings.chooseTheme(forest!)
  expect(requests).toEqual([selected!.url, custom!.url, forest!.wallpapers[0].url])
  expect(fetch).not.toHaveBeenCalled()
  settings.dispose()
  expect(resolveObjectURL(custom!.url)).toBeUndefined()
})

test('a custom selection survives admission and preference writes without exposing the default URL', async () => {
  const image = Promise.withResolvers<Blob>()
  const decoding = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const app = start(
    CUSTOM,
    () => {
      started.resolve()
      return decoding.promise
    },
    () => image.promise,
  )
  expect(app.requests).toEqual([])
  expect(app.background()).toBe('var(--background)')
  app.detach()
  const live = view()
  app.settings.bind(live.root)
  app.settings.update({ font: 19 })
  expect(live.background()).toBe('var(--background)')
  expect(app.saved()).toMatchObject({ wall: CUSTOM, layout: LayoutMode.Scrolling, font: 19 })
  image.resolve(photo())
  await started.promise
  expect(live.background()).toBe('var(--background)')
  decoding.resolve()
  await app.settings.ready
  const { wall } = app.settings.snapshot()
  expect(wall.url).toStartWith('blob:')
  expect(app.requests).toEqual([wall.url])
  expect(live.background()).toContain(wall.url)
  expect(app.background()).toBe('')
  app.settings.dispose()
  expect(resolveObjectURL(wall.url)).toBeUndefined()
})

test('the default is requested once and saved in place of a missing custom image', async () => {
  for (const key of [CUSTOM, fallback.key]) {
    const app = start(key)
    await app.settings.ready
    expect(app.requests).toEqual([fallback.url])
    expect(app.background()).toContain(fallback.url)
    expect(app.settings.snapshot().wall).toBe(fallback)
    expect(app.saved().wall).toBe(fallback.key)
    app.settings.dispose()
  }
})

test('a wallpaper that could not be downloaded stays selected behind the default', async () => {
  const app = start(selected!.key, async (url) => {
    if (url === selected!.url) throw new Error('Offline')
  })
  const before = app.saved()
  await app.settings.ready
  expect(app.requests).toEqual([selected!.url, fallback.url])
  expect(app.background()).toContain(fallback.url)
  expect(app.settings.snapshot().wall).toBe(selected!)
  expect(app.saved()).toEqual(before)
  app.settings.dispose()
})

test('a bad custom image releases its URL and a failed default leaves the theme color', async () => {
  const app = start(
    CUSTOM,
    async () => {
      throw new Error('Invalid image')
    },
    async () => photo(),
  )
  await app.settings.ready
  expect(app.requests).toEqual([expect.stringMatching(/^blob:/), fallback.url])
  expect(resolveObjectURL(app.requests[0]!)).toBeUndefined()
  expect(app.background()).toBe('var(--background)')
  app.settings.dispose()
})

test('a new upload wins over a late cached selection without loading a default', async () => {
  const read = Promise.withResolvers<Blob>()
  const app = start(CUSTOM, undefined, () => read.promise)
  await app.settings.addWallpaper(photo())
  const { wall } = app.settings.snapshot()
  read.resolve(photo())
  await app.settings.ready
  expect(app.requests).toEqual([wall.url])
  expect(app.background()).toContain(wall.url)
  expect(app.settings.snapshot().custom).toBe(wall)
  app.settings.dispose()
})

test('a new theme cancels the initial decode and a late failure cannot request a fallback', async () => {
  const pending = Promise.withResolvers<void>()
  let startup: AbortSignal | undefined
  const app = start(selected!.key, async (url, signal) => {
    if (url !== selected!.url) return
    startup = signal
    await pending.promise
  })
  await app.settings.chooseTheme(forest!)
  expect(startup?.aborted).toBe(true)
  pending.reject(new Error('Offline'))
  await app.settings.ready
  const [chosen] = forest!.wallpapers
  expect(app.requests).toEqual([selected!.url, chosen.url])
  expect(app.background()).toContain(chosen.url)
  expect(app.saved().wall).toBe(chosen.key)
  app.settings.dispose()
})

test('disposal during custom decode releases the URL without binding or requesting a fallback', async () => {
  jest.useFakeTimers()
  const started = Promise.withResolvers<AbortSignal>()
  const pending = Promise.withResolvers<void>()
  const app = start(
    CUSTOM,
    (_url, signal) => {
      started.resolve(signal)
      return pending.promise
    },
    async () => photo(),
  )
  const signal = await started.promise
  app.settings.dispose()
  expect(signal.aborted).toBe(true)
  await app.settings.ready
  expect(jest.getTimerCount()).toBe(0)
  expect(app.requests).toHaveLength(1)
  expect(resolveObjectURL(app.requests[0]!)).toBeUndefined()
  expect(app.background()).toBe('')
  expect(app.saved().wall).toBe(CUSTOM)
})

async function pendingFallback() {
  const started = Promise.withResolvers<AbortSignal>()
  const pending = Promise.withResolvers<void>()
  const app = start(selected!.key, async (url, signal) => {
    if (url === selected!.url) throw new Error('Missing')
    if (url !== fallback.url) return
    started.resolve(signal)
    await pending.promise
  })
  const signal = await started.promise
  const pick = app.settings.chooseWallpaper(fallback)
  return { ...app, pick, pending, signal }
}

test('the picker waits for the shared fallback to be displayed and saved', async () => {
  const app = await pendingFallback()
  let settled = false
  const pick = app.pick.then(() => {
    settled = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(settled).toBe(false)
  expect(app.background()).toBe('var(--background)')
  app.pending.resolve()
  await pick
  expect(app.settings.snapshot().wall).toBe(fallback)
  expect(app.saved().wall).toBe(fallback.key)
  expect(app.background()).toContain(fallback.url)
  await app.settings.ready
  expect(app.requests).toEqual([selected!.url, fallback.url])
  app.settings.dispose()
})

test('a shared fallback error reaches the picker while startup completes on the theme color', async () => {
  const app = await pendingFallback()
  const failure = new Error('Could not decode Liftoff')
  app.pending.reject(failure)
  await expect(app.pick).rejects.toBe(failure)
  await app.settings.ready
  expect(app.settings.snapshot().wall).toBe(selected!)
  expect(app.saved().wall).toBe(selected!.key)
  expect(app.background()).toBe('var(--background)')
  expect(app.requests).toEqual([selected!.url, fallback.url])
  app.settings.dispose()
})

test('a later theme supersedes the shared fallback even if decoding succeeds late', async () => {
  const app = await pendingFallback()
  const next = app.settings.chooseTheme(forest!)
  expect(app.signal.aborted).toBe(true)
  app.pending.resolve()
  await Promise.all([app.pick, next, app.settings.ready])
  const [chosen] = forest!.wallpapers
  expect(app.requests).toEqual([selected!.url, fallback.url, chosen.url])
  expect(app.saved().wall).toBe(chosen.key)
  expect(app.background()).toContain(chosen.url)
  app.settings.dispose()
})

test('disposing a shared fallback cancels the picker without surfacing an abort error', async () => {
  const app = await pendingFallback()
  app.settings.dispose()
  expect(app.signal.aborted).toBe(true)
  app.pending.reject(app.signal.reason)
  await Promise.all([app.pick, app.settings.ready])
  expect(app.requests).toEqual([selected!.url, fallback.url])
  expect(app.saved().wall).toBe(selected!.key)
  expect(app.background()).toBe('')
})

test('the picker can retry a failed default and shares concurrent selections', async () => {
  let offline = true
  const app = start(fallback.key, async () => {
    if (offline) throw new Error('Offline')
  })
  await app.settings.ready
  expect(app.background()).toBe('var(--background)')
  offline = false
  await Promise.all([app.settings.chooseWallpaper(fallback), app.settings.chooseTheme(tokyo)])
  expect(app.requests).toEqual([fallback.url, fallback.url])
  expect(app.background()).toContain(fallback.url)
  app.settings.dispose()
})

test('a picker choice in progress takes priority over the default for a missing custom image', async () => {
  const read = Promise.withResolvers<Blob | undefined>()
  const picking = Promise.withResolvers<void>()
  const app = start(
    CUSTOM,
    () => picking.promise,
    () => read.promise,
  )
  const choice = app.settings.chooseTheme(forest!)
  read.resolve(undefined)
  picking.resolve()
  await Promise.all([choice, app.settings.ready])
  expect(app.requests).toEqual([forest!.wallpapers[0].url])
  expect(app.background()).toContain(forest!.wallpapers[0].url)
  app.settings.dispose()
})

test('switching themes during custom decode preserves the local picker entry', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const pending = Promise.withResolvers<void>()
  const app = start(
    CUSTOM,
    async (url, signal) => {
      if (!url.startsWith('blob:')) return
      started.resolve(signal)
      await pending.promise
    },
    async () => photo(),
  )
  const signal = await started.promise
  await app.settings.chooseTheme(forest!)
  expect(signal.aborted).toBe(true)
  pending.reject(new Error('Cancelled'))
  await app.settings.ready
  const { custom, wall } = app.settings.snapshot()
  expect(wall).toBe(forest!.wallpapers[0])
  expect(custom?.url).toStartWith('blob:')
  expect(app.requests).toEqual([custom!.url, wall.url])
  expect(app.background()).toContain(wall.url)
  app.settings.dispose()
  expect(resolveObjectURL(custom!.url)).toBeUndefined()
})

test('a late gallery read cannot hold up the decoded background or a fresh binding', async () => {
  const cache = Promise.withResolvers<Blob>()
  const image = Promise.withResolvers<void>()
  const app = start(
    selected!.key,
    () => image.promise,
    () => cache.promise,
  )
  let ready = false
  void app.settings.ready.then(() => {
    ready = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(ready).toBe(false)
  app.detach()
  image.resolve()
  await app.settings.ready
  const desktop = view()
  app.settings.bind(desktop.root)
  expect(desktop.background()).toContain(selected!.url)
  expect(app.requests).toEqual([selected!.url])
  expect(app.settings.snapshot().custom).toBeUndefined()
  app.settings.dispose()
  cache.resolve(photo())
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(app.settings.snapshot().custom).toBeUndefined()
})

test('a stalled local lookup retires before the fallback and late bytes cannot replace a choice', async () => {
  jest.useFakeTimers()
  const cache = Promise.withResolvers<Blob>()
  const app = start(CUSTOM, undefined, () => cache.promise)
  jest.advanceTimersByTime(IMAGE_TIMEOUT_MS - 1)
  expect(app.requests).toEqual([])
  jest.advanceTimersByTime(1)
  await app.settings.ready
  expect(app.background()).toContain(fallback.url)
  expect(app.requests).toEqual([fallback.url])
  await app.settings.chooseTheme(forest!)
  cache.resolve(photo())
  await cache.promise
  expect(app.settings.snapshot().custom).toBeUndefined()
  expect(app.saved().wall).toBe(forest!.wallpapers[0].key)
  expect(jest.getTimerCount()).toBe(0)
  app.settings.dispose()
})

test('a timed out custom decode revokes the blob URL and waits for the real fallback', async () => {
  jest.useFakeTimers()
  const started = Promise.withResolvers<AbortSignal>()
  const replacing = Promise.withResolvers<void>()
  const image = Promise.withResolvers<void>()
  const app = start(
    CUSTOM,
    (url, signal) => {
      if (url === fallback.url) {
        replacing.resolve()
        return image.promise
      }
      started.resolve(signal)
      return new Promise<void>(() => {})
    },
    async () => photo(),
  )
  const signal = await started.promise
  expect(jest.getTimerCount()).toBe(1)
  jest.advanceTimersByTime(IMAGE_TIMEOUT_MS)
  await replacing.promise
  expect(signal.aborted).toBe(true)
  expect(resolveObjectURL(app.requests[0]!)).toBeUndefined()
  expect(app.requests).toEqual([expect.stringMatching(/^blob:/), fallback.url])
  expect(app.background()).toBe('var(--background)')
  image.resolve()
  await app.settings.ready
  expect(app.background()).toContain(fallback.url)
  app.settings.update({ font: 18 })
  expect(app.saved().wall).toBe(CUSTOM)
  expect(jest.getTimerCount()).toBe(0)
  app.settings.dispose()
})

test('stalled browser images drop their sources in order and leave a stable solid background', async () => {
  jest.useFakeTimers()
  const cancelled: string[] = []
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const replacing = Promise.withResolvers<void>()
  installPageGlobals({
    Image: class {
      src = ''
      decode() {
        if (this.src === selected!.url) return first.promise
        replacing.resolve()
        return second.promise
      }
      removeAttribute(name: string) {
        if (name === 'src') cancelled.push(this.src)
      }
    },
  })
  const app = start(selected!.key, decode)
  let ready = false
  void app.settings.ready.then(() => {
    ready = true
  })
  jest.advanceTimersByTime(IMAGE_TIMEOUT_MS - 1)
  expect(cancelled).toEqual([])
  expect(app.requests).toEqual([selected!.url])
  jest.advanceTimersByTime(1)
  await replacing.promise
  expect(cancelled).toEqual([selected!.url])
  expect(ready).toBe(false)
  expect(app.requests).toEqual([selected!.url, fallback.url])
  jest.advanceTimersByTime(IMAGE_TIMEOUT_MS)
  await app.settings.ready
  expect(cancelled).toEqual(app.requests)
  expect(jest.getTimerCount()).toBe(0)
  first.resolve()
  second.resolve()
  await Promise.all([first.promise, second.promise])
  expect(app.background()).toBe('var(--background)')
  expect(app.saved().wall).toBe(selected!.key)
  app.settings.dispose()
})

test('the picker shares the timing and error of a stalled fallback, then can retry', async () => {
  jest.useFakeTimers()
  const app = await pendingFallback()
  expect(jest.getTimerCount()).toBe(1)
  jest.advanceTimersByTime(IMAGE_TIMEOUT_MS)
  await expect(app.pick).rejects.toThrow('Wallpaper loading timed out')
  await app.settings.ready
  expect(app.signal.aborted).toBe(true)
  expect(app.background()).toBe('var(--background)')
  expect(app.saved().wall).toBe(selected!.key)
  await app.settings.chooseTheme(forest!)
  app.pending.resolve()
  await app.pending.promise
  expect(app.requests).toEqual([selected!.url, fallback.url, forest!.wallpapers[0].url])
  expect(app.background()).toContain(forest!.wallpapers[0].url)
  expect(app.saved().wall).toBe(forest!.wallpapers[0].key)
  expect(jest.getTimerCount()).toBe(0)
  app.settings.dispose()
})

test('disposal releases a hung cache lookup without starting a new request', async () => {
  jest.useFakeTimers()
  const cache = Promise.withResolvers<Blob>()
  const app = start(CUSTOM, undefined, () => cache.promise)
  app.settings.dispose()
  await app.settings.ready
  expect(jest.getTimerCount()).toBe(0)
  expect(app.requests).toEqual([])
  expect(app.saved().wall).toBe(CUSTOM)
})

function stallSelection(key: string) {
  const cache = Promise.withResolvers<Blob>()
  const still = Promise.withResolvers<void>()
  const app = start(
    key,
    async (url) => {
      if (url === selected!.url) await still.promise
    },
    () => cache.promise,
  )
  jest.advanceTimersByTime(IMAGE_TIMEOUT_MS)
  return { ...app, cache, still }
}

test.each([CUSTOM, selected!.key])(
  'a timeout leaves %s selected for the next healthy boot',
  async (key) => {
    jest.useFakeTimers()
    const app = stallSelection(key)
    await app.settings.ready
    expect(app.background()).toContain(fallback.url)
    expect(app.saved().wall).toBe(key)
    app.settings.update({ font: 18 })
    app.settings.observeLayout(LayoutMode.Tiling)
    expect(app.saved()).toMatchObject({ wall: key, font: 18, layout: LayoutMode.Tiling })
    app.settings.dispose()
    const requests: string[] = []
    const next = new Settings({
      storage: app.storage,
      images: { read: async () => photo(), async write() {}, async remove() {} },
      async load(url) {
        requests.push(url)
      },
    })
    await next.ready
    const { wall } = next.snapshot()
    expect(wall.key).toBe(key)
    expect(requests).toEqual([wall.url])
    next.dispose()
    expect(jest.getTimerCount()).toBe(0)
  },
)

test.each([CUSTOM, selected!.key])(
  'the user can keep the displayed fallback after %s times out',
  async (key) => {
    jest.useFakeTimers()
    const app = stallSelection(key)
    await app.settings.ready
    expect(app.saved().wall).toBe(key)
    const count = app.requests.length
    await app.settings.chooseWallpaper(fallback)
    app.cache.resolve(photo())
    app.still.resolve()
    await Promise.all([app.cache.promise, app.still.promise])
    app.settings.update({ blur: 9 })
    expect(app.saved().wall).toBe(fallback.key)
    expect(app.settings.snapshot().wall).toBe(fallback)
    expect(app.requests).toHaveLength(count)
    expect(app.background()).toContain(fallback.url)
    app.settings.dispose()
  },
)
