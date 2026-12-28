import { expect, test } from 'bun:test'
import { observeControl } from '../../../desktop-preview/taskbar-observer'
import { preferenceView } from '../../../src/desktop/preference-view'
import { Settings, themes } from '../../../src/desktop/preferences'
import { LayoutMode } from '../../../src/wm/contract'

test('a slider invalidates only its own field and preserves gallery identity', async () => {
  const settings = new Settings({ storage: null, load: async () => {} })
  const controls = new AbortController()
  try {
    await settings.ready
    const initial = settings.snapshot()
    const prefs = preferenceView(settings, controls.signal)
    using gallery = observeControl(() => prefs.theme)
    using wall = observeControl(() => prefs.wall)
    using opacity = observeControl(() => prefs.opacity)
    using blur = observeControl(() => prefs.blur)
    for (const value of [70, 71, 72]) {
      settings.update({ opacity: value })
      expect(opacity.samples().at(-1)).toBe(value)
    }
    expect(blur.samples()).toEqual([initial.blur])
    settings.update({ blur: 8, font: 21, clock24: false, motion: false })
    settings.observeLayout(LayoutMode.Tiling)
    expect(blur.samples()).toEqual([initial.blur, 8])
    expect(opacity.samples()).toEqual([initial.opacity, 70, 71, 72])
    expect(gallery.samples()).toHaveLength(1)
    expect(wall.samples()).toHaveLength(1)
    expect(prefs).toEqual(settings.snapshot())
    await settings.chooseTheme(themes[1]!)
    expect(gallery.samples().at(-1)).toBe(themes[1]!)
    const photo = prefs.theme.wallpapers[1]!
    expect(photo).toBe(themes[1]!.wallpapers[1]!)
    await settings.chooseWallpaper(photo)
    expect(wall.samples().at(-1)).toBe(photo)
    expect(gallery.samples()).toHaveLength(2)
  } finally {
    controls.abort()
    settings.dispose()
  }
})

test('the custom wallpaper can appear after the gallery opens and be reselected', async () => {
  let saved: string | null = null
  const settings = new Settings({
    storage: {
      getItem: () => saved,
      setItem: (_key, value) => {
        saved = value
      },
    },
    load: async () => {},
    images: { read: async () => undefined, write: async () => {}, remove: async () => {} },
  })
  const controls = new AbortController()
  try {
    await settings.ready
    const prefs = preferenceView(settings, controls.signal)
    using custom = observeControl(() => prefs.custom)
    using wall = observeControl(() => prefs.wall)
    expect(custom.samples().at(-1)).toBeUndefined()
    const file = new File(['image'], 'photo.png', { type: 'image/png' })
    await settings.addWallpaper(file)
    const photo = custom.samples().at(-1)!
    expect(photo).toBe(settings.snapshot().custom!)
    expect(wall.samples().at(-1)).toBe(photo)
    await settings.chooseWallpaper(prefs.theme.wallpapers[0])
    await settings.chooseWallpaper(prefs.custom!)
    expect(wall.samples().at(-1)).toBe(photo)
    expect(custom.samples()).toHaveLength(2)
    await settings.addWallpaper(file)
    expect(custom.samples().at(-1)).not.toBe(photo)
    expect(prefs.custom).toBe(prefs.wall)
  } finally {
    controls.abort()
    settings.dispose()
  }
})
