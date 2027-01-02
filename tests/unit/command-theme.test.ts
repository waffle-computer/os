import { expect, onTestFinished, test } from 'bun:test'
import { Catalogue } from '../../src/commands/catalogue'
import { parseCli } from '../../src/commands/cli'
import { Kind, Source, refused, type Caller } from '../../src/commands/contract'
import { Settings, themes } from '../../src/desktop/preferences'
import type { LoadImage } from '../../src/desktop/preferences/images'
import { chooseTheme, SetTheme, themeCommand } from '../../src/desktop/preferences/theme-command'
import { DesktopProgram } from '../../src/session/commands/desktop-command'
import { installPageGlobals } from './fixtures/page-globals'

const [initial] = themes
const nord = themes.find((theme) => theme.key === 'nord')!

function caller(current = () => true) {
  const controller = new AbortController()
  const context: Caller = {
    signal: controller.signal,
    current,
    source: Source.Guest,
  }
  return { context, stop: () => controller.abort() }
}

async function desktop(load?: LoadImage) {
  let json: string | null = null
  const saved = () => json
  const storage = {
    getItem: saved,
    setItem(_key: string, value: string) {
      json = value
    },
  }
  const settings = new Settings({ storage, load })
  onTestFinished(() => settings.dispose())
  await settings.ready
  const catalogue = new Catalogue(
    () => undefined,
    () => {},
  )
  const lifetime = new AbortController()
  catalogue.register(SetTheme, themeCommand(settings), lifetime.signal)
  onTestFinished(() => lifetime.abort())
  const pick = (theme: string, context = caller().context) =>
    catalogue.bind(context)(SetTheme, { theme })
  return { settings, saved, pick, catalogue }
}

test('theme and set theme resolve to the same change through the CLI', async () => {
  const { catalogue, settings } = await desktop()
  const commands = catalogue.declarations(caller().context)
  for (const args of [
    ['theme', nord.key],
    ['set', 'theme', initial.key],
  ]) {
    const command = await parseCli(DesktopProgram.Waffle, args, commands)
    if (!command.ok) throw new Error(command.error)
    expect(command.kind).toBe(Kind.Change)
    expect(await command.run()).toMatchObject({ ok: true, changed: true, after: args.at(-1) })
    expect(settings.snapshot().theme.key).toBe(args.at(-1)!)
  }
})

test('a theme command reports the committed selection and leaves a custom wallpaper alone on retry', async () => {
  const { settings, saved, pick } = await desktop(async () => {})
  expect(await pick(nord.key)).toEqual({
    ok: true,
    changed: true,
    before: initial.key,
    after: nord.key,
  })
  expect(settings.snapshot().theme).toBe(nord)
  expect(JSON.parse(saved()!).theme).toBe(nord.key)
  installPageGlobals({ caches: { open: async () => ({ put: async () => {} }) } })
  const image = Bun.file(new URL(nord.wallpapers[0].thumbnail))
  await settings.addWallpaper(new File([image], 'photo.webp', { type: 'image/webp' }))
  const wallpaper = settings.snapshot().custom!
  const previous = saved()
  expect(await pick(nord.key)).toEqual({
    ok: true,
    changed: false,
    before: nord.key,
    after: nord.key,
  })
  expect(settings.snapshot().wall).toBe(wallpaper)
  expect(saved()).toBe(previous)
})

test('theme controls use the catalogue and surface a refusal when detached', async () => {
  const { catalogue, settings } = await desktop()
  const origin = caller()
  const dispatch = catalogue.bind({ ...origin.context, source: Source.User })
  await chooseTheme(dispatch, nord)
  expect(settings.snapshot().theme).toBe(nord)
  origin.stop()
  await expect(chooseTheme(dispatch, initial)).rejects.toThrow()
  expect(settings.snapshot().theme).toBe(nord)
})

test('unknown keys and broken wallpaper images leave the selection intact', async () => {
  const { pick, settings, saved } = await desktop(async (url) => {
    if (url === nord.wallpapers[0].url) throw new Error('Offline')
  })
  expect(await pick('../photo')).toMatchObject({ ok: false, usage: true })
  expect(await pick(nord.key)).toEqual(refused('Offline'))
  expect(settings.snapshot().theme).toBe(initial)
  expect(saved()).toBeNull()
})

test('a denied save still reports the theme applied to this desktop', async () => {
  const { pick, settings, saved } = await desktop()
  const locks = { request: () => Promise.reject(new Error('Denied')) }
  installPageGlobals({ navigator: { locks } })
  expect(await pick(nord.key)).toMatchObject({ ok: true, before: initial.key, after: nord.key })
  expect(settings.snapshot().theme).toBe(nord)
  expect(saved()).toBeNull()
})

test('Stop cancels a pending decode even if the decoder ignores the signal', async () => {
  const gate = Promise.withResolvers<void>()
  const decoding = Promise.withResolvers<AbortSignal>()
  const { pick, settings, saved } = await desktop(async (url, signal) => {
    if (url !== nord.wallpapers[0].url) return
    decoding.resolve(signal)
    await gate.promise
  })
  const origin = caller()
  const result = pick(nord.key, origin.context)
  const signal = await decoding.promise
  origin.stop()
  expect(signal.aborted).toBe(true)
  expect((await result).ok).toBe(false)
  gate.resolve()
  expect(settings.snapshot().theme).toBe(initial)
  expect(saved()).toBeNull()
})

test('locking while the theme waits for storage prevents both the save and the live change', async () => {
  const { pick, settings, saved } = await desktop()
  let unlocked = true
  const locks = {
    async request(_key: string, _options: LockOptions, write: () => unknown) {
      unlocked = false
      const result = write()
      unlocked = true
      return result
    },
  }
  installPageGlobals({ navigator: { locks } })
  const result = await pick(nord.key, caller(() => unlocked).context)
  expect(result.ok).toBe(false)
  expect(settings.snapshot().theme).toBe(initial)
  expect(saved()).toBeNull()
})

test('a newer request for the same theme survives cancellation of its predecessor', async () => {
  const gate = Promise.withResolvers<void>()
  const { pick, settings } = await desktop(async (url) => {
    if (url === nord.wallpapers[0].url) await gate.promise
  })
  const origin = caller()
  const first = pick(nord.key, origin.context)
  const second = pick(nord.key)
  origin.stop()
  gate.resolve()
  expect((await first).ok).toBe(false)
  expect(await second).toMatchObject({ ok: true, before: initial.key, after: nord.key })
  expect(settings.snapshot().theme).toBe(nord)
})

test('the result describes the commit even if another caller acts before the lock returns', async () => {
  const { pick, settings, saved } = await desktop()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const locks = {
    async request(_key: string, _options: LockOptions, write: () => unknown) {
      const result = write()
      entered.resolve()
      await gate.promise
      return result
    },
  }
  installPageGlobals({ navigator: { locks } })
  const first = pick(nord.key)
  await entered.promise
  expect(settings.snapshot().theme).toBe(nord)
  expect(JSON.parse(saved()!).theme).toBe(nord.key)
  const second = pick(initial.key)
  gate.resolve()
  expect(await first).toMatchObject({ ok: true, before: initial.key, after: nord.key })
  expect(await second).toMatchObject({ ok: true, before: nord.key, after: initial.key })
  expect(settings.snapshot().theme).toBe(initial)
})
