import { expect, test } from 'bun:test'
import { Settings, themes, type PickerState } from '../../../src/desktop/preferences'

const [tokyo, forest] = themes
const [defaultWall, road] = tokyo.wallpapers

function observe(settings: Settings) {
  const states: PickerState[] = []
  const stop = settings.followPicker((state) => states.push(state))
  return { states, current: () => states.at(-1)!, stop }
}

test('a shared request follows the last pressed tile across panel changes', async () => {
  const gate = Promise.withResolvers<void>()
  const urls: string[] = []
  const settings = new Settings({
    storage: null,
    load(url) {
      urls.push(url)
      return url === defaultWall.url ? gate.promise : Promise.resolve()
    },
  })
  const first = observe(settings)
  const wallpaper = settings.chooseWallpaper(defaultWall)
  expect(first.current().pending).toBe(defaultWall)
  first.stop()
  const theme = settings.chooseTheme(tokyo)
  const reopened = observe(settings)
  expect(reopened.current().pending).toBe(tokyo)
  expect(reopened.current().loaded(defaultWall)).toBe(false)
  gate.resolve()
  await Promise.all([wallpaper, theme, settings.ready])
  expect(urls).toEqual([defaultWall.url])
  expect(first.current().pending).toBe(defaultWall)
  expect(reopened.current().pending).toBeUndefined()
  expect(reopened.current().loaded(defaultWall)).toBe(true)
  expect(reopened.current().loaded(road!)).toBe(false)
  settings.dispose()
})

test('canceling and disposing ignore late decodes and preserve the displayed wallpaper', async () => {
  const gate = Promise.withResolvers<void>()
  const settings = new Settings({
    storage: null,
    load: (url) => (url === defaultWall.url ? Promise.resolve() : gate.promise),
  })
  await settings.ready
  const view = observe(settings)
  const slow = settings.chooseWallpaper(road!)
  await settings.chooseWallpaper(defaultWall)
  expect(view.current().pending).toBeUndefined()
  const other = settings.chooseTheme(forest!)
  const count = view.states.length
  settings.dispose()
  gate.resolve()
  await Promise.all([slow, other])
  expect(view.states).toHaveLength(count)
  expect(view.current().loaded(road!)).toBe(false)
  expect(view.current().loaded(forest!.wallpapers[0])).toBe(false)
  expect(settings.snapshot().wall).toBe(defaultWall)
})

test('headless selections without a decoder never claim to have loaded an image', async () => {
  const settings = new Settings({ storage: null })
  await settings.ready
  const view = observe(settings)
  await settings.chooseWallpaper(road!)
  expect(view.current().loaded(defaultWall)).toBe(false)
  expect(view.current().loaded(road!)).toBe(false)
  settings.dispose()
})

test('a failed saved image is still checked but only the decoded fallback is marked', async () => {
  const settings = new Settings({
    storage: { getItem: () => JSON.stringify({ wall: road!.key }), setItem() {} },
    async load(url) {
      if (url === road!.url) throw new DOMException('Decode failed', 'EncodingError')
    },
  })
  await settings.ready
  const view = observe(settings)
  expect(settings.snapshot().wall).toBe(road!)
  expect(view.current().loaded(road!)).toBe(false)
  expect(view.current().loaded(defaultWall)).toBe(true)
  const retry = settings.chooseWallpaper(road!)
  expect(view.current().pending).toBe(road!)
  view.stop()
  await expect(retry).rejects.toThrow('Decode failed')
  const reopened = observe(settings)
  expect(reopened.current().failure).toEqual({
    target: road!,
    message: "Couldn't load Winding road. Select it to try again.",
  })
  await settings.chooseWallpaper(defaultWall)
  expect(reopened.current().failure).toBeUndefined()
  settings.dispose()
})

for (const startup of [false, true]) {
  const scenario = startup ? 'a shared startup decode' : 'a pending wallpaper'
  test(`rejecting an unsupported upload preserves ${scenario}`, async () => {
    const gate = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    let saved = JSON.stringify({ wall: startup ? road!.key : defaultWall.key })
    const settings = new Settings({
      storage: {
        getItem: () => saved,
        setItem: (_, value) => {
          saved = value
        },
      },
      async load(url, signal) {
        if (url !== road!.url) return
        signals.push(signal)
        await gate.promise
      },
    })
    const view = observe(settings)
    if (!startup) await settings.ready
    const choice = settings.chooseWallpaper(road!)
    const invalid = new File(['photo'], 'photo.heic', { type: 'image/heic' })
    try {
      await expect(settings.addWallpaper(invalid)).rejects.toThrow('Choose a PNG')
      expect(signals).toHaveLength(1)
      expect(signals[0]!.aborted).toBe(false)
      expect(view.current().pending).toBe(road!)
      expect(view.current().failure?.message).toContain('Choose a PNG')
    } finally {
      gate.resolve()
      await Promise.all([choice, settings.ready])
    }
    expect(settings.snapshot().wall).toBe(road!)
    expect(view.current().loaded(road!)).toBe(true)
    expect(view.current().pending).toBeUndefined()
    expect(JSON.parse(saved).wall).toBe(road!.key)
    expect(JSON.parse(saved).choice).toBeDefined()
    const next = settings.chooseTheme(forest!)
    expect(view.current().failure).toBeUndefined()
    expect(view.current().pending).toBe(forest!)
    await next
    expect(settings.snapshot().theme).toBe(forest!)
    settings.dispose()
  })
}
