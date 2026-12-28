import { expect, mock, spyOn, test } from 'bun:test'
import { Settings } from '../../../src/desktop/preferences'
import { installPageGlobals } from '../fixtures/page-globals'
import { desktop } from './live-harness'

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
  const { terminals, main, stage, console, wm } = h.context()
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
    expect(surface).toBe(stage)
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

test('waits, stops and both follower states dismiss loading independently of the status text', async () => {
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
    mode.stopped()
    expect(retry.aborted).toBe(true)
    mode.status(text, true)
    const [, , local] = h.mountBoot.mock.calls[2]!
    mode.following(undefined)
    expect(local.aborted).toBe(true)
    mode.status(text, true)
    expect(mode.coversSystemLog).toBe(false)
    mode.following({ extras: [] })
    mode.status(text, true)
    expect(h.mountBoot).toHaveBeenCalledTimes(3)
    const { settings } = h.views[0]!.services
    using dispose = spyOn(settings, 'dispose')
    mode.stopped()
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
