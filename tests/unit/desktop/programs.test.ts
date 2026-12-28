import { expect, mock, spyOn, test } from 'bun:test'
import { BootFamily } from '../../../src/session/catalog'
import { makeUnit } from '../fixtures/payloads'
import { desktop } from './live-harness'

function withInventory() {
  const h = desktop()
  const { image } = h.app.platform
  const dash = makeUnit(BootFamily.Dash, BootFamily.Dash, '/usr/bin/dash', [], ['/bin/sh'])
  const grep = makeUnit('grep', 'grep', '/usr/bin/grep', [], ['/bin/grep'])
  const broken = makeUnit('cat', 'coreutils', '/usr/bin/cat', [])
  image.units.push(dash.unit, grep.unit, broken.unit)
  image.urls = { dash: dash.url, grep: grep.url, cat: 'data:,short' }
  return h
}

function withClipboard() {
  const h = withInventory()
  const writeText = mock(async (_text: string) => {})
  Object.assign(h.page.roots.main.ownerDocument.defaultView!, {
    navigator: { clipboard: { writeText } },
  })
  return { h, writeText }
}

test('the leader can look up an installed path without clipboard access until the view retires', async () => {
  const h = withInventory()
  try {
    using inventory = spyOn(h.app.session, 'listPrograms')
    await h.start()
    const { programs } = h.views[0]!.services
    expect(inventory).not.toHaveBeenCalled()
    const tools = programs!()
    expect(tools).toHaveLength(1)
    const dash = tools[0]!
    expect(dash).toMatchObject({ name: 'dash', aliases: ['/bin/sh'], path: '/usr/bin/dash' })
    expect(dash.copyPath).toBeUndefined()
    expect(dash.showPath()).toBe(dash.path)
    const entry = h.app.session.listPrograms().find((tool) => tool.name === dash.name)!
    inventory.mockReturnValueOnce([{ ...entry, path: '/other/dash' }])
    expect(dash.showPath()).toBeUndefined()
    h.lock()
    expect(programs!()).toEqual([])
    expect(dash.showPath()).toBeUndefined()
    h.lock(false)
    expect(dash.showPath()).toBe(dash.path)

    h.view.dispose()
    h.attach()
    const next = h.views[1]!
    await Promise.all(next.pending)
    expect(dash.showPath()).toBeUndefined()
    const active = next.services.programs!()[0]!
    expect(active.showPath()).toBe(dash.path)
    h.mode().following({ extras: [] })
    expect(active.showPath()).toBeUndefined()
    expect(h.views[2]!.services.programs).toBeUndefined()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    expect(h.app.boots[0]!.extraHandles[0]!.writes).toEqual([])
  } finally {
    await h.shutdown()
  }
})

test('a new boot invalidates saved actions even if the same program is installed', async () => {
  const { h, writeText } = withClipboard()
  try {
    await h.start()
    const { session } = h.app
    const { bootId } = session.state
    const dash = h.views[0]!.services.programs!()[0]!
    await session.close()
    using compositor = spyOn(session, 'openWayland').mockRejectedValue(
      new Error('No browser Worker'),
    )
    await session.open()
    expect(session.state.bootId).not.toBe(bootId)
    expect(compositor).toHaveBeenCalledTimes(1)
    const next = h.views[1]!
    await Promise.all(next.pending)
    expect(next.services.programs!()[0]!.showPath()).toBe(dash.path)
    expect(dash.showPath()).toBeUndefined()
    expect(await dash.copyPath!()).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
  } finally {
    await h.shutdown()
  }
})

test('only the live leader can copy an installed executable from the guest inventory', async () => {
  const { h, writeText } = withClipboard()
  try {
    using inventory = spyOn(h.app.session, 'listPrograms')
    await h.start()
    const { programs } = h.views[0]!.services
    expect(inventory).not.toHaveBeenCalled()
    const tools = programs!()
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ name: 'dash', aliases: ['/bin/sh'], path: '/usr/bin/dash' })
    await expect(h.app.session.installProgram('cat')).rejects.toThrow()
    await h.app.session.installProgram('grep')
    expect(programs!().map((entry) => entry.name)).toEqual(['dash', 'grep'])
    expect(writeText).not.toHaveBeenCalled()
    const copyPath = tools[0]!.copyPath!
    inventory.mockReturnValueOnce([])
    expect(await copyPath()).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    expect(await copyPath()).toBe(true)
    expect(writeText.mock.calls).toEqual([['/usr/bin/dash']])
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    expect(h.app.boots[0]!.extraHandles[0]!.writes).toEqual([])
    writeText.mockRejectedValueOnce(new Error('denied'))
    await expect(copyPath()).rejects.toThrow('Could not copy the executable path.')
    h.lock()
    expect(await copyPath()).toBe(false)
    h.lock(false)
    const pending = Promise.withResolvers<void>()
    writeText.mockImplementationOnce(() => pending.promise)
    const copying = copyPath()
    h.mode().following({ extras: [] })
    pending.resolve()
    expect(await copying).toBe(false)
    expect(h.views[1]!.services.programs).toBeUndefined()
    expect(programs!()).toEqual([])
    expect(await copyPath()).toBe(false)
    expect(writeText).toHaveBeenCalledTimes(3)
  } finally {
    await h.shutdown()
  }
})
