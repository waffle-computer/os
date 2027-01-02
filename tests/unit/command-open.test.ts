import { afterEach, expect, test } from 'bun:test'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { Source, type CommandContext } from '../../src/commands/contract'
import { App } from '../../src/desktop/contracts'
import { FilesModel } from '../../src/desktop/files/model'
import { launch, type OpenHost } from '../../src/desktop/open'
import { homePath } from '../../src/session/home/paths'
import { desktopFiles, Kind, type DesktopFiles } from '../../src/session/home/files'
import { DEFAULT_VIEWPORT, WindowKind, WmCommandKind as Op } from '../../src/wm'
import { addTerminal, addWayland, createEngine } from './wm/harness'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup.reverse()
  for (const release of cleanup) await release()
  cleanup.length = 0
})

function desktop(files?: FilesModel) {
  const { engine } = createEngine()
  const stop = new AbortController()
  const keys = new Map<string, symbol>()
  const show = (appId: string) => {
    const id = 'client-' + keys.size
    keys.set(id, Symbol())
    engine.run([{ kind: Op.AddWindow, windowKind: WindowKind.App, id, appId }])
    return id
  }
  const host: OpenHost = {
    frame: () => engine.frame.get(),
    mountKey: (id) => keys.get(id),
    focus: (id) => engine.run([{ kind: Op.Focus, id }]),
    showFiles: () => show(App.Files),
    showSettings: () => show(App.Settings),
    selectPage: () => true,
    services: {
      files: () => files,
      canOpenTerminal: () => true,
      newTerminal: async (output?: string) => {
        const id = 'terminal-' + keys.size
        keys.set(id, Symbol())
        engine.run([addTerminal(id, { output })])
        return id
      },
    },
  }
  const context: CommandContext = {
    source: Source.Guest,
    cwd: '/home/user/Notes',
    signal: stop.signal,
    current: () => !stop.signal.aborted,
    windowId: (id) => (engine.get(id) ? 'public-' + id : undefined),
    dispatch: () => {
      throw new Error('Unexpected nested action')
    },
  }
  return { host, context, stop, keys, engine, show }
}

async function home(read?: DesktopFiles['read']) {
  const disk = await createTestFilesystem()
  cleanup.push(disk.dispose)
  const root = await disk.root('/')
  cleanup.push(() => root.close())
  await root.mkdir('home/user/Notes', { recursive: true })
  await root.symlink('/other', 'home/user/link')
  const port = await desktopFiles(disk, '/home/user')
  await port.create('~/Notes', 'Friday notes.txt', Kind.File, '<script>no()</script>\n')
  await port.create('~', 'binary', Kind.File, '\0')
  const model = await FilesModel.create(read ? { ...port, read } : port)
  cleanup.push(() => model.dispose())
  return { ...desktop(model), model }
}

test('guest and browser paths stay inside Home, including after parent components', () => {
  expect(homePath('file')).toBe('~/file')
  expect(homePath('../x', '/home/user/Notes')).toBe('~/x')
  expect(homePath('/home/user', '/tmp')).toBe('~')
  expect(homePath('~/Notes/./x', '/tmp')).toBe('~/Notes/x')
  expect(homePath('.', '/tmp')).toBeUndefined()
  for (const path of ['../user', '/home/user2', '~/..', 'a/../../b', 'x\\y', 'x\0y', '\ud800'])
    expect(homePath(path)).toBeUndefined()
})

test('open uses the guest cwd, preserves quoted text and returns the same live Files ID', async () => {
  const { host, context, model } = await home()
  const first = await launch(host, { path: '.' }, context)
  expect(first).toEqual({ ok: true, target: 'public-client-0', changed: true })
  expect(model.state.path).toBe('~/Notes')
  const input = { app: 'files', path: './Friday notes.txt' }
  expect(await launch(host, input, context)).toEqual(first)
  expect(model.state.preview?.text).toBe('<script>no()</script>\n')
  expect(await launch(host, input, context)).toMatchObject({ ok: true, changed: false })
  expect(host.frame().windows.size).toBe(1)
})

test('links, binary data and missing paths do not launch Files or replace the current view', async () => {
  const { host, context, model } = await home()
  const initial = model.state
  for (const path of [
    '../link',
    '../link/x',
    '../binary',
    'https://example.org',
    'file:///x',
    'unknown',
    '/etc/passwd',
    './Friday notes.txt/',
  ]) {
    expect(await launch(host, { path }, context)).toMatchObject({ ok: false })
    expect(model.state).toBe(initial)
    expect(host.frame().windows.size).toBe(0)
  }
})

test('a person opening a binary file sees the preview error in Files', async () => {
  const { host, context, model } = await home()
  const pending = launch(host, { path: '~/binary' }, { ...context, source: Source.User })
  expect(host.frame().focusedId).toBe('client-0')
  expect(await pending).toMatchObject({ ok: false })
  expect(model.state.error).toContain('UTF-8')
})

test('late terminal completion cannot report another window as a new terminal', async () => {
  const { host, context, stop } = desktop()
  const input = { app: App.Terminal, additional: true }
  await launch(host, input, context)
  host.services.newTerminal = () => {}
  expect(launch(host, input, context)).toMatchObject({ ok: false })
  host.services.newTerminal = () => Promise.reject(new Error('Terminal unavailable'))
  expect(await launch(host, input, context)).toMatchObject({ ok: false })
  const completion = Promise.withResolvers<string | null>()
  host.services.newTerminal = () => completion.promise
  const pending = launch(host, input, context)
  stop.abort()
  completion.resolve('terminal-0')
  expect(await pending).toMatchObject({ ok: false })
})

test('only the terminal accepts an extra instance, including on a child output', async () => {
  const { host, context, engine } = desktop()
  engine.run([addWayland('guest', { width: 100, height: 100 }, { appId: 'Settings' })])
  const settings = { app: 'Settings' }
  expect(launch(host, settings, context)).toEqual({
    ok: true,
    target: 'public-client-0',
    changed: true,
  })
  expect(launch(host, settings, context)).toMatchObject({ ok: true, changed: false })
  for (const input of [
    { ...settings, additional: true },
    { ...settings, path: '.' },
    { app: 'Terminal', path: '$(id)' },
    { app: 'Editor' },
    { app: 'bash' },
  ])
    expect(launch(host, input, context)).toMatchObject({ ok: false })
  const output = 'side'
  engine.run([{ kind: Op.AttachOutput, id: output, viewport: DEFAULT_VIEWPORT }])
  const terminal = { app: 'Terminal', additional: true }
  expect(await launch(host, terminal, { ...context, output })).toMatchObject({
    ok: true,
    target: 'public-terminal-1',
  })
  expect(engine.get('terminal-1')?.output).toBe(output)
  expect(await launch(host, { ...terminal, output }, context)).toMatchObject({
    ok: true,
    target: 'public-terminal-2',
  })
})

for (const change of ['stop', 'replace', 'switch focus']) {
  test(change + ' while a preview is being read', async () => {
    const ready = Promise.withResolvers<void>()
    const read = Promise.withResolvers<string>()
    const { host, context, stop, keys, model } = await home(() => {
      ready.resolve()
      return read.promise
    })
    await launch(host, { path: '.' }, context)
    const opening = launch(host, { path: 'Friday notes.txt' }, context)
    await ready.promise
    if (change === 'stop') stop.abort()
    if (change === 'replace') keys.set('client-0', Symbol())
    if (change === 'switch focus') await launch(host, { app: 'Settings' }, context)
    read.resolve('Friday')
    const switched = change === 'switch focus'
    expect(await opening).toMatchObject({ ok: switched })
    expect(model.state.preview?.text).toBe(switched ? 'Friday' : undefined)
    expect(host.frame().focusedId).toBe(switched ? 'client-1' : 'client-0')
  })
}

test('the file association sees a confined path only for implicit opens', async () => {
  const { host, show, context, model } = await home()
  const selected: string[] = []
  const opened: (string | undefined)[] = []
  let id: string | undefined
  host.services.fileHandler = (path, signal) => {
    expect(signal).toBe(context.signal)
    selected.push(path)
    return App.Editor
  }
  host.services.openEditor = async (path, signal) => {
    expect(signal).toBe(context.signal)
    opened.push(path)
    id ??= show(App.Editor)
    return id
  }
  const input = { path: './Friday notes.txt' }
  expect(await launch(host, input, context)).toMatchObject({ ok: true, target: 'public-client-0' })
  expect(await launch(host, { app: App.Editor, path: '../text' }, context)).toMatchObject({
    ok: true,
    target: 'public-client-0',
  })
  expect(await launch(host, { ...input, app: App.Files }, context)).toMatchObject({ ok: true })
  expect(model.state.preview?.text).toBe('<script>no()</script>\n')
  for (const app of [undefined, App.Editor]) {
    expect(await launch(host, { app, path: '../../outside' }, context)).toMatchObject({ ok: false })
  }
  expect(selected).toEqual(['~/Notes/Friday notes.txt'])
  expect(opened).toEqual(['~/Notes/Friday notes.txt', '~/text'])
})

test('a stopped file association cannot call the provider or launch Files', async () => {
  const { host, context, engine, stop } = await home()
  const choice = Promise.withResolvers<typeof App.Editor>()
  host.services.fileHandler = () => choice.promise
  let called = false
  host.services.openEditor = () => {
    called = true
    return null
  }
  const result = launch(host, { path: 'note.txt' }, context)
  stop.abort()
  choice.resolve(App.Editor)
  expect(await result).toMatchObject({ ok: false })
  expect(called).toBe(false)
  expect(engine.windowIds).toBeEmpty()
})

test('the editor cannot report a guest, retired mount or stopped request as success', async () => {
  const { host, context, show, keys, stop } = desktop()
  const other = show(App.Files)
  host.services.openEditor = () => other
  const input = { app: App.Editor, path: 'note.txt' }
  expect(await launch(host, input, context)).toMatchObject({ ok: false })
  const id = show(App.Editor)
  const response = Promise.withResolvers<string>()
  host.services.openEditor = () => response.promise
  const result = launch(host, input, context)
  keys.set(id, Symbol())
  response.resolve(id)
  expect(await result).toMatchObject({ ok: false })
  const pending = launch(host, input, context)
  stop.abort()
  expect(await pending).toMatchObject({ ok: false })
})
