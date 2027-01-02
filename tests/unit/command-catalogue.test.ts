import { expect, test } from 'bun:test'
import { Catalogue } from '../../src/commands/catalogue'
import { Kind, Source, type Caller } from '../../src/commands/contract'
import type { Command } from '../../src/commands/declaration'
import { parseCli } from '../../src/commands/cli'
import { DesktopProgram } from '../../src/session/commands/desktop-command'
import { desktop } from './desktop/live-harness'

const action: Command<string> = {
  id: 'sample choose',
  title: 'Choose sample',
  kind: Kind.Change,
  aliases: ['select'],
  grammar: () => ({
    usage: 'VALUE',
    parse: ([input]) => (input ? { ok: true, input } : { ok: false, error: 'Missing value' }),
  }),
}

function fixture() {
  const owner = new AbortController()
  const catalogue = new Catalogue(
    () => undefined,
    () => {},
  )
  const caller: Caller = { source: Source.User, current: () => true, signal: owner.signal }
  return { catalogue, owner, caller }
}

test('IDs and aliases have one owner. Disposal never redirects a captured action to a replacement', async () => {
  const { catalogue, caller, owner } = fixture()
  const first = new AbortController()
  const runs: string[] = []
  const run = (input: string) => {
    runs.push(input)
    return { ok: true } as const
  }
  catalogue.register(action, run, first.signal)
  const duplicate = { ...action, id: 'select', aliases: [] }
  const conflict = { ...action, id: 'other', aliases: ['sample choose'] }
  for (const command of [action, duplicate, conflict])
    expect(() => catalogue.register(command, run, owner.signal)).toThrow()
  const before = await parseCli(
    DesktopProgram.Waffle,
    ['select', 'old'],
    catalogue.declarations(caller),
  )
  if (!before.ok) throw new Error(before.error)
  first.abort()
  expect(catalogue.declarations(caller)).toBeEmpty()
  expect(() => catalogue.register(action, run, first.signal)).toThrow()
  let enabled = false
  catalogue.register(action, run, owner.signal, () => enabled)
  const dispatch = catalogue.bind(caller)
  expect(await dispatch(action, 'disabled')).toMatchObject({ ok: false })
  enabled = true
  expect(await before.run()).toMatchObject({ ok: false })
  expect(await dispatch({ ...action }, 'copy')).toMatchObject({ ok: false })
  expect(await dispatch(action, 'new')).toEqual({ ok: true })
  owner.abort()
  expect(runs).toEqual(['new'])
})

test('revoking the owner ends the caller before an outstanding read returns', async () => {
  const { catalogue, caller, owner } = fixture()
  const input = Promise.withResolvers<string>()
  let value = 'initial'
  catalogue.register(
    action,
    async (next, context) => {
      await input.promise
      if (context.current()) value = next
      return { ok: true }
    },
    owner.signal,
  )
  const pending = catalogue.bind({ ...caller, source: Source.Guest })(action, 'late')
  owner.abort()
  expect(await pending).toMatchObject({ ok: false })
  input.resolve('done')
  await input.promise
  expect(value).toBe('initial')
})

test('automation follows the boot across attachments and refuses requests begun before Stop or detach', async () => {
  const h = desktop()
  try {
    await h.start()
    const dispatch = h.app.session.desktopCommands!
    const { commands } = h.views[0]!.services
    const { automation } = commands
    const signal = new AbortController().signal
    const response = async (origin = async () => undefined) => {
      const out: string[] = []
      let status: number | undefined
      await dispatch(
        {
          cmd: DesktopProgram.Waffle,
          argv: ['list', '--json'],
          cwd: '/home/user',
          pid: 30,
          signal,
          origin,
        },
        {
          async stdout(text) {
            out.push(text)
          },
          async exit(code) {
            status = code
          },
          async stderr(text) {
            throw new Error(text)
          },
          async error(text) {
            throw new Error(text)
          },
        },
      )
      expect(out).toHaveLength(1)
      return { status, ...JSON.parse(out[0]!) }
    }
    const first = await response()
    expect(first).toMatchObject({ ok: true, status: 0, windows: [{ id: 'w1' }] })
    const wait = Promise.withResolvers<undefined>()
    const late = response(() => wait.promise)
    automation.stop()
    automation.resume()
    expect(await late).toMatchObject({ ok: false, status: 1 })
    wait.resolve(undefined)
    const other = Promise.withResolvers<undefined>()
    const retired = response(() => other.promise)
    h.view.dispose()
    expect(await response()).toMatchObject({ ok: false })
    await h.attach().mounted
    other.resolve(undefined)
    expect(await retired).toMatchObject({ ok: false })
    expect(h.views[1]!.services.commands).toBe(commands)
    expect(await response()).toEqual(first)
    automation.stop()
    expect(await response()).toMatchObject({ ok: false, status: 1 })
    automation.resume()
    expect(await response()).toEqual(first)
  } finally {
    await h.shutdown()
  }
  expect(h.app.session.desktopCommands).toBeUndefined()
})
