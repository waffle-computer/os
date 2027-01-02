import { expect, jest, mock, spyOn, test } from 'bun:test'
import { FONT_LOAD_LIMIT_MS } from '../../../src/desktop/live'
import { Settings } from '../../../src/desktop/preferences'
import { NOTICE } from '../../../src/ui/recovery'
import { installPageGlobals } from '../fixtures/page-globals'
import { nextMacrotask } from '../ui/desktop-test-helpers'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { desktop, holdWallpaper } from './live-harness'

test('the dark splash honors saved motion and prepares the wallpaper once for the live desktop', async () => {
  const decode = mock(async () => {})
  installPageGlobals({
    localStorage: {
      getItem: (key: string) => (key === 'waffle.desktop.preferences' ? '{"motion":false}' : null),
    },
    Image: class {
      decode = decode
    },
  })
  const h = desktop()
  const mode = h.mode()
  const { terminals, main, console, wm } = h.context()
  const openFirst = terminals.openFirst.bind(terminals)
  const handoffs: { covered: boolean; hidden: boolean }[] = []
  using admit = spyOn(terminals, 'openFirst').mockImplementation(() => {
    handoffs.push({ covered: mode.coversSystemLog, hidden: Boolean(console.hidden) })
    return openFirst()
  })
  try {
    expect(mode.coversSystemLog).toBe(false)
    const starting = h.start()
    const [surface, motion, signal] = h.mountBoot.mock.calls[0]!
    expect(surface).toBe(main)
    expect(motion).toBe(false)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(main.dataset.theme).toBeUndefined()
    expect(mode.coversSystemLog).toBe(true)
    expect(h.page.status.textContent).toBe('Opening terminal…')
    expect(wm.engine.layers).toHaveLength(0)
    expect(mode.toggleOverview()).toBe(false)
    await starting
    expect(h.mountBoot).toHaveBeenCalledTimes(1)
    expect(signal.aborted).toBe(true)
    expect(handoffs).toEqual([{ covered: false, hidden: false }])
    expect(admit).toHaveBeenCalledTimes(1)
    expect(console.hidden).toBe(true)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(h.views[0]!.services.progress?.()).toBe('Starting shell…')
    mode.status('Late progress', true)
    expect(mode.coversSystemLog).toBe(false)
    expect(h.mountBoot).toHaveBeenCalledTimes(1)
  } finally {
    await h.shutdown()
  }
})

test('waits, stops and a missing mirror dismiss loading independently of the status text', async () => {
  const h = desktop()
  const mode = h.mode()
  const text = 'Opening workspace…'
  try {
    mode.status(text)
    expect(h.mountBoot).not.toHaveBeenCalled()
    mode.status(text, true)
    const [, , first] = h.mountBoot.mock.calls[0]!
    mode.status('Reading disk', true)
    expect(h.mountBoot).toHaveBeenCalledTimes(1)
    mode.status('Reading disk', false)
    expect(first.aborted).toBe(true)
    expect(mode.coversSystemLog).toBe(false)
    mode.status(text, true)
    const [, , retry] = h.mountBoot.mock.calls[1]!
    h.stage().stopped()
    expect(retry.aborted).toBe(true)
    mode.status(text, true)
    const [, , local] = h.mountBoot.mock.calls[2]!
    h.stage().follow(undefined)
    expect(local.aborted).toBe(true)
    mode.status(text, true)
    expect(mode.coversSystemLog).toBe(false)
    h.stage().follow({ extras: [] })
    mode.status(text, true)
    expect(mode.coversSystemLog).toBe(true)
    await h.view.mounted
    expect(mode.coversSystemLog).toBe(false)
    expect(h.mountBoot).toHaveBeenCalledTimes(4)
    const { settings } = h.views[0]!.services
    using dispose = spyOn(settings, 'dispose')
    h.stage().stopped()
    expect(dispose).not.toHaveBeenCalled()
    mode.status(text, true)
    expect(mode.coversSystemLog).toBe(true)
    mode.status(text)
    expect(mode.coversSystemLog).toBe(false)
  } finally {
    await h.shutdown()
  }
})

test('reattaching in flight replaces only the splash, then admits the same boot', async () => {
  using dispose = spyOn(Settings.prototype, 'dispose')
  const h = desktop()
  try {
    const previous = h.mode()
    const starting = h.start()
    const [, , signal] = h.mountBoot.mock.calls[0]!
    h.view.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(previous.coversSystemLog).toBe(false)
    expect(signal.aborted).toBe(true)
    previous.status('Stale progress', true)
    expect(h.mountBoot).toHaveBeenCalledTimes(1)
    const current = h.attach()
    const [, , fresh] = h.mountBoot.mock.calls[1]!
    expect(h.page.status.textContent).toBe('Opening terminal…')
    expect(h.mode().coversSystemLog).toBe(true)
    await starting
    expect(fresh.aborted).toBe(true)
    const { settings } = h.views[0]!.services
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    current.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)
    expect(() => settings.bind(h.page.roots.main)).toThrow()
  } finally {
    await h.shutdown()
  }
})

test('a failed loading view retires before reporting and a fresh attachment can retry', async () => {
  const h = desktop()
  const error = new Error('Could not display splash')
  h.mountBoot.mockImplementationOnce(() => {
    throw error
  })
  try {
    const previous = h.mode()
    const starting = h.start()
    const [, , signal] = h.mountBoot.mock.calls[0]!
    expect(signal.aborted).toBe(true)
    expect(previous.coversSystemLog).toBe(false)
    expect(h.context().signal.aborted).toBe(true)
    await Promise.resolve()
    expect(h.failure.mock.calls).toEqual([[error]])
    h.attach()
    expect(h.mode().coversSystemLog).toBe(true)
    await starting
    expect(h.mountBoot).toHaveBeenCalledTimes(2)
    expect(h.mode().coversSystemLog).toBe(false)
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
  } finally {
    await h.shutdown()
  }
})

test('only a blank press on the covered stage preserves the focused terminal field', async () => {
  const wallpaper = holdWallpaper()
  const h = desktop()
  const stage = h.context().stage as unknown as FakeElement
  const doc = stage.ownerDocument
  const press = (target: FakeElement) => target.dispatchEvent(new FakeEvent('mousedown'))
  try {
    const starting = h.start()
    const early = stage.querySelector('textarea')!
    early.focus()
    expect(press(early)).toBe(true)
    await starting
    const field = doc.activeElement!
    expect(field.tagName).toBe('TEXTAREA')
    expect(press(stage)).toBe(false)
    expect(press(field)).toBe(true)
    h.app.session.onSaveError!('Disk full')
    const dismiss = h.page.button()!
    expect(press(dismiss)).toBe(true)
    dismiss.click()
    expect(h.page.banner()).toBeUndefined()
    const editor = doc.createElement('textarea')
    doc.body.append(editor)
    editor.focus()
    expect(press(stage)).toBe(true)
    expect(doc.activeElement).toBe(editor)
    field.focus()
    wallpaper.release()
    await h.view.mounted
    await Promise.all(h.views[0]!.pending)
    expect(press(stage)).toBe(true)
  } finally {
    wallpaper.release()
    await h.shutdown()
  }
})

test('the desktop waits for the Latin font and keeps host notices usable until fallback', async () => {
  const font = Promise.withResolvers<FontFace[]>()
  const load = mock(() => font.promise)
  const h = desktop(load)
  try {
    expect(load).toHaveBeenCalledWith('14px "Geist Variable"', 'Waffle')
    await h.start()
    expect(h.mode().coversSystemLog).toBe(true)
    expect(h.views).toHaveLength(0)
    h.app.session.onSaveError!('Disk full')
    expect(h.page.banner()).toBe(NOTICE)
    h.page.button()!.click()
    expect(h.page.banner()).toBeUndefined()
    font.reject(new Error('Missing font'))
    await h.view.mounted
    await Promise.all(h.views[0]!.pending)
    expect(h.mode().coversSystemLog).toBe(false)
    expect(h.failure).not.toHaveBeenCalled()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
  } finally {
    await h.shutdown()
  }
})

test('a stalled font falls back only after its deadline and still needs the selected image', async () => {
  jest.useFakeTimers()
  const wallpaper = holdWallpaper()
  const font = Promise.withResolvers<FontFace[]>()
  const h = desktop(() => font.promise)
  try {
    const mode = h.mode()
    h.stage().follow({ extras: [] })
    jest.advanceTimersByTime(FONT_LOAD_LIMIT_MS)
    await Promise.resolve()
    expect(mode.coversSystemLog).toBe(true)
    expect(h.views).toHaveLength(0)
    wallpaper.release()
    await h.view.mounted
    expect(mode.coversSystemLog).toBe(false)
    expect(h.views).toHaveLength(1)
  } finally {
    jest.useRealTimers()
    wallpaper.release()
    await h.shutdown()
  }
})

test('a late decode after reattachment cannot reveal the replacement or admit a second shell', async () => {
  const previous = holdWallpaper()
  const h = desktop()
  const current = holdWallpaper()
  try {
    await h.start()
    expect(h.mode().coversSystemLog).toBe(true)
    h.view.dispose()
    expect(previous.cancel).toHaveBeenCalledTimes(1)
    const replacement = h.attach()
    expect(current.decode).toHaveBeenCalledTimes(1)
    previous.release()
    await nextMacrotask()
    expect(h.views).toHaveLength(0)
    expect(h.mode().coversSystemLog).toBe(true)
    current.release()
    await replacement.mounted
    await Promise.all(h.views[0]!.pending)
    expect(h.mode().coversSystemLog).toBe(false)
    expect(h.views).toHaveLength(1)
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
  } finally {
    previous.release()
    current.release()
    await h.shutdown()
  }
})

test('stopping during decode prevents a late reveal and leaves the next attempt in control', async () => {
  const wallpaper = holdWallpaper()
  const h = desktop()
  try {
    const mode = h.mode()
    h.stage().follow({ extras: [] })
    expect(mode.coversSystemLog).toBe(true)
    h.stage().stopped()
    expect(mode.coversSystemLog).toBe(false)
    mode.status('Opening workspace', true)
    wallpaper.release()
    await nextMacrotask()
    expect(h.views).toHaveLength(0)
    expect(mode.coversSystemLog).toBe(true)
    h.stage().follow({ extras: [] })
    await h.view.mounted
    expect(mode.coversSystemLog).toBe(false)
    expect(h.views).toHaveLength(1)
  } finally {
    wallpaper.release()
    await h.shutdown()
  }
})
