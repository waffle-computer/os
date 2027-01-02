import { expect, test } from 'bun:test'
import { calculateTerminalFittedFont, TerminalSession } from 'ghostty-webgpu'
import { Settings, themes, type Preferences } from '../../../src/desktop/preferences'
import { LayoutMode } from '../../../src/wm/contract'
import { TerminalStyles, type TerminalAppearance } from '../../../src/terminal/appearance'
import { FakeDocument } from '../wm/fake-dom'

const [tokyo, forest, gruvbox] = themes
const load = () => Promise.resolve()

function saved(initial: string | null = null) {
  let text = initial
  return {
    getItem: () => text,
    setItem(_key: string, value: string) {
      text = value
    },
  }
}

test('only a WM frame changes the saved layout and identical frames do not notify again', async () => {
  const storage = saved()
  const settings = new Settings({ storage, load })
  const frames: Preferences[] = []
  const stop = settings.follow((prefs) => frames.push(prefs))
  expect(frames[0]).toMatchObject({ layout: LayoutMode.Floating, theme: tokyo })
  const values = { opacity: 70, blur: 0, font: 22, clock24: false, motion: false }
  const requested = { ...values, layout: LayoutMode.Scrolling }
  settings.update(requested)
  expect(settings.snapshot().layout).toBe(LayoutMode.Floating)
  settings.observeLayout(LayoutMode.Tiling)
  settings.observeLayout(LayoutMode.Tiling)
  stop()
  await settings.chooseTheme(forest!)
  await settings.chooseWallpaper(forest!.wallpapers[1]!)
  settings.dispose()
  expect(frames).toHaveLength(3)
  expect(frames[2]).toMatchObject({ ...values, layout: LayoutMode.Tiling })
  expect(storage.getItem()).not.toContain('url')
  const restored = new Settings({ storage, load })
  expect(restored.snapshot()).toEqual(settings.snapshot())
  restored.dispose()
})

test('untrusted preferences cannot supply styles, wallpaper URLs, or a foreign theme', () => {
  const storage = saved(
    JSON.stringify({
      layout: 'fake',
      opacity: 50,
      font: 12.5,
      blur: '2',
      motion: null,
      clock24: false,
      theme: 'tokyo-night',
      wall: forest!.wallpapers[0].key,
      custom: 'https://invalid',
    }),
  )
  const settings = new Settings({ storage })
  expect(settings.snapshot()).toMatchObject({
    layout: LayoutMode.Floating,
    opacity: 82,
    font: 15,
    blur: 18,
    clock24: false,
    theme: tokyo,
    wall: tokyo.wallpapers[0],
  })
  expect(settings.snapshot().custom).toBeUndefined()
  settings.update({ opacity: NaN, blur: -1, font: Infinity })
  expect(settings.snapshot()).toMatchObject({ opacity: 82, font: 15, blur: 18 })
  settings.dispose()
})

test('denied storage and broken JSON leave live controls usable', () => {
  const deny = () => {
    throw new Error('Storage denied')
  }
  for (const storage of [saved('{'), { getItem: deny, setItem: deny }]) {
    const settings = new Settings({ storage })
    settings.update({ font: 12 })
    expect(settings.snapshot().font).toBe(12)
    settings.dispose()
  }
})

test('desktop pitch reaches open and new terminals, then resets to console spacing', async () => {
  const settings = new Settings({ storage: saved(), load })
  const root = new FakeDocument().createElement('div')
  Object.assign(root.style, { getPropertyPriority: () => '' })
  const styles = new TerminalStyles()
  const active = await TerminalSession.create()
  const stockHeight = active.appearance.font.lineHeight
  const release = styles.bind(active)
  const consoleFont = active.appearance.font
  let later: TerminalSession | undefined
  let detach: (() => void) | undefined
  try {
    expect(consoleFont.lineHeight).toBe(stockHeight)
    settings.bind(root as unknown as HTMLElement, (appearance) => styles.set(appearance))
    const initial = styles.snapshot()
    later = await TerminalSession.create({
      appearance: { font: initial.font, theme: initial.theme },
    })
    detach = styles.bind(later, initial)
    const { font } = active.appearance
    expect(later.appearance.font).toEqual(font)
    expect(font).toMatchObject({ size: 15, weight: 400, letterSpacing: 0 })
    const metrics = { advanceWidth: 9, fontAscent: 15, fontDescent: 5 }
    for (const ratio of [1, 2]) {
      const fit = calculateTerminalFittedFont(font, metrics, ratio)
      expect([fit.cssCellWidth, fit.cssCellHeight]).toEqual([9, 18])
    }
    settings.update({ font: 20 })
    await settings.chooseTheme(forest!)
    expect(active.appearance.font).toEqual({ ...font, size: 20 })
    expect(later.appearance.font).toEqual(active.appearance.font)
    styles.set()
    expect(active.appearance.font).toEqual(consoleFont)
    expect(later.appearance.font).toEqual(consoleFont)
  } finally {
    settings.dispose()
    release()
    detach?.()
    active.dispose()
    later?.dispose()
  }
})

test('only the last requested theme reaches the shell, Ghostty and saved settings', async () => {
  const slow = Promise.withResolvers<void>()
  const storage = saved()
  const settings = new Settings({
    storage,
    load: (url) => (url === forest!.wallpapers[0].url ? slow.promise : load()),
  })
  const root = new FakeDocument().createElement('div')
  const { style } = root
  Object.assign(style, { getPropertyPriority: () => '' })
  style.setProperty('--wall', 'none')
  root.dataset.theme = 'previous'
  const terminal = new TerminalStyles()
  const calls: TerminalAppearance[] = []
  const detach = settings.bind(root as unknown as HTMLElement, (appearance) => {
    calls.push(appearance)
    terminal.set(appearance)
    expect(style.getPropertyValue('--background')).toBe(terminal.snapshot().background)
  })
  await settings.ready
  expect(style.getPropertyValue('--wall')).toContain(tokyo.wallpapers[0].url)
  const pending = settings.chooseTheme(forest!)
  settings.update({ opacity: 90, blur: 12, motion: false })
  expect(calls).toHaveLength(1)
  expect(style.getPropertyValue('--opacity')).toBe('90%')
  expect(style.getPropertyValue('--blur')).toBe('12px')
  expect(root.dataset.motion).toBe('false')
  settings.update({ font: 20 })
  await settings.chooseTheme(gruvbox!)
  slow.resolve()
  await pending
  expect(calls).toHaveLength(3)
  expect(root.dataset.theme).toBe(gruvbox!.key)
  expect(style.getPropertyValue('--wall')).toContain(gruvbox!.wallpapers[0].url)
  expect(style.getPropertyValue('--accent')).toBe(gruvbox!.colors.accent)
  expect(style.getPropertyValue('--font')).toBe('20px')
  expect(terminal.font.size).toBe(20)
  expect(terminal.snapshot().background).toBe(gruvbox!.colors.background)
  expect(storage.getItem()).toContain(gruvbox!.key)
  settings.dispose()
  expect(root.dataset.theme).toBe('previous')
  expect(root.dataset.motion).toBeUndefined()
  expect(style.getPropertyValue('--wall')).toBe('none')
  expect(style.getPropertyValue('--accent')).toBe('')
  detach()
})

test('failed and forged wallpaper choices never replace a working selection', async () => {
  const settings = new Settings({ load: () => Promise.reject(new Error('Offline')) })
  const initial = settings.snapshot()
  await expect(settings.chooseTheme(forest!)).rejects.toThrow('Offline')
  await expect(settings.chooseTheme({ ...forest! })).rejects.toThrow('Unknown theme')
  await expect(
    settings.chooseWallpaper({ ...initial.wall, url: 'data:text/plain,bad' }),
  ).rejects.toThrow('Unknown wallpaper')
  await expect(settings.chooseWallpaper(forest!.wallpapers[0])).rejects.toThrow('Unknown wallpaper')
  expect(settings.snapshot()).toBe(initial)
  settings.dispose()
})

test('closing the desktop cancels pending work and any writes after disposal', async () => {
  const storage = saved()
  const pending = Promise.withResolvers<void>()
  const settings = new Settings({ storage, load: () => pending.promise })
  const next = settings.chooseTheme(forest!)
  settings.dispose()
  pending.resolve()
  await next
  settings.update({ blur: 0 })
  expect(storage.getItem()).toBeNull()
  expect(settings.snapshot().theme).toBe(tokyo)
})

test('a headless consumer can switch built-ins without a browser image decoder', async () => {
  const settings = new Settings({ storage: saved() })
  await settings.chooseTheme(forest!)
  expect(settings.snapshot().wall).toBe(forest!.wallpapers[0])
  settings.dispose()
})
