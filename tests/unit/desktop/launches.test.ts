import { expect, spyOn, test } from 'bun:test'
import { ProgramState } from '../../../src/session/catalog'
import { GuestServices } from '../../../src/session/guest-services'
import { MAIN_OUTPUT } from '../../../src/wm'
import { desktop } from './live-harness'

function program(name: string, path: string) {
  return { name, path, package: name, state: { kind: ProgramState.OnDemand }, aliases: [] }
}

const codex = program('codex', '/usr/bin/codex')
const blender = program('blender', '/usr/bin/blender')

test('launches use fixed commands, including for on-demand apps, and leave installed paths alone', async () => {
  const h = desktop()
  try {
    await h.start()
    const { session } = h.app
    using inventory = spyOn(GuestServices.prototype, 'listPrograms').mockReturnValue([
      codex,
      blender,
    ])
    const hasProgram = session.hasProgram.bind(session)
    const registered = new Set(['/opt/bin/bun', '/opt/bin/pi'])
    using programs = spyOn(session, 'hasProgram').mockImplementation(
      (path) => registered.has(path) || hasProgram(path),
    )
    using launch = spyOn(h.context(), 'newTerminal').mockResolvedValue(null)
    const { services } = h.views[0]!
    const apps = services.terminalApps!(false)
    expect(apps.map((app) => app.title)).toEqual([
      'Bun',
      'Pi',
      'Codex',
      'Codex · Resume last session',
      'Blender',
    ])
    expect(services.terminalApps!(true)).toEqual(apps.slice(0, -1))
    expect(services.programs!()).toEqual([])
    expect(programs).toHaveBeenCalledWith(codex.path)
    expect(launch).not.toHaveBeenCalled()
    for (const app of apps) services.newTerminal(app)
    expect(launch.mock.calls.map(([output, app]) => [output, app?.command])).toEqual([
      [MAIN_OUTPUT, '/opt/bin/bun repl && exit'],
      [MAIN_OUTPUT, '/opt/bin/pi && exit'],
      [MAIN_OUTPUT, '/usr/bin/codex && exit'],
      [MAIN_OUTPUT, '/usr/bin/codex resume --last && exit'],
      [MAIN_OUTPUT, '/usr/bin/blender && exit'],
    ])
    registered.clear()
    inventory.mockReturnValue([
      { ...codex, state: { kind: ProgramState.Failed, reason: 'Offline' } },
    ])
    expect(services.terminalApps!(false)).toEqual(apps.slice(2, 4))
    expect(services.programs!()).toEqual([])
    inventory.mockReturnValue([
      { ...codex, path: '/tmp/codex; echo nope', aliases: [codex.path] },
      program('blender', '/home/user/blender'),
    ])
    expect(services.terminalApps!(false)).toEqual([])
    for (const app of apps) services.newTerminal(app)
    expect(launch).toHaveBeenCalledTimes(apps.length)
  } finally {
    await h.shutdown()
  }
})

test('saved launches cannot open through a lock, detached controls or a follower', async () => {
  const h = desktop()
  try {
    await h.start()
    using inventory = spyOn(GuestServices.prototype, 'listPrograms').mockReturnValue([codex])
    using launch = spyOn(h.context(), 'newTerminal').mockResolvedValue(null)
    const { services } = h.views[0]!
    const app = services.terminalApps!(false)[0]!
    expect(app.title).toBe('Codex')
    expect(inventory).toHaveBeenCalled()
    h.lock()
    services.newTerminal(app)
    h.lock(false)
    h.mode().following({ extras: [] })
    services.newTerminal(app)
    expect(services.terminalApps!(false)).toEqual([])
    expect(h.views[1]!.services.terminalApps).toBeUndefined()
    expect(launch).not.toHaveBeenCalled()
  } finally {
    await h.shutdown()
  }
})
