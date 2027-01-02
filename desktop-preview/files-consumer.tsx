import { createRoot, createSignal, flush } from 'solid-js'
import { isDev, render } from '@solidjs/web'
import { installDiagnosticsBridge } from '@solidjs/diagnostics/browser'
import { createBrowserDispatcher } from '@shaulavo/hotkeys'
import { createRuntime } from '@waffle-os/runtime'
import { desktopFiles, Kind } from '../src/session/home/files'
import { FilesApp, FilesModel, fileShortcuts } from '../src/desktop/files'
import { resultWindow } from '../src/desktop/commands/results'

if (!isDev) throw new Error('The Files smoke test needs a Solid development build.')

function subscriptions(model: FilesModel) {
  const subscribe = model.subscribe.bind(model)
  let active = 0
  model.subscribe = (listener) => {
    const release = subscribe(listener)
    active++
    return () => {
      release()
      active--
    }
  }
  return () => active
}

/** A second consumer can replace the model without remounting Files. */
async function mountFiles() {
  installDiagnosticsBridge()
  await using setup = new AsyncDisposableStack()
  const runtime = createRuntime({ filesystem: { storage: 'memory' } })
  setup.defer(() => runtime.dispose())
  const fs = runtime.filesystem
  await fs.ready()
  await fs.mkdirp('/first')
  await fs.mkdirp('/second/notes')
  const first = await FilesModel.create(await desktopFiles(fs, '/first'))
  setup.defer(() => first.dispose())
  await first.create('notes', Kind.File)
  const second = await FilesModel.create({
    ...(await desktopFiles(fs, '/second')),
    watch() {
      throw new Error('Watch unavailable')
    },
    download: undefined,
    create: undefined,
    rename: undefined,
    removeFolder: undefined,
  })
  setup.defer(() => second.dispose())
  const firstCount = subscriptions(first)
  const secondCount = subscriptions(second)
  const host = document.querySelector('main')!
  const [current, setCurrent] = createSignal(first)
  const { bindings, commands, readContext, attach } = fileShortcuts(document)
  const keys = createBrowserDispatcher({ root: host, keymap: bindings })
  setup.defer(keys.dispose)
  keys.attachElement(keys.createNode({ commands, readContext }), host)
  const unmount = render(() => <FilesApp model={current()} bindItem={attach} />, host)
  setup.defer(unmount)
  const lifetime = setup.move()
  return {
    add: (path: string) => fs.mkdirp((current() === first ? '/first/' : '/second/') + path),
    replace() {
      setCurrent(second)
    },
    subscriptions: () => [firstCount(), secondCount()],
    dispose: () => lifetime.disposeAsync(),
  }
}

/** Observe the model already mounted by the desktop, without opening a second Home. */
function observeSearch() {
  const follow = FilesModel.prototype.followSearch
  let active = 0
  let current: () => FilesModel
  FilesModel.prototype.followSearch = function (listener) {
    current = () => this
    active++
    const stop = follow.call(this, listener)
    return () => {
      active--
      stop()
    }
  }
  return {
    active: () => active,
    create: (name = 'added.md') => current().create(name, Kind.File),
    remove(name: string) {
      const entry = current().state.entries.find((item) => item.name === name)
      if (!entry) throw new Error('Missing test file ' + name)
      return current().remove(entry)
    },
    restore() {
      FilesModel.prototype.followSearch = follow
    },
  }
}

/** Give the preview the same late Home connection as a booting desktop. */
async function delayHome() {
  const { Desktop } = await import('../src/desktop/shell')
  const [connected, connect] = createSignal(false)
  const show = Desktop.prototype.show
  let restoreFiles: (() => void) | undefined
  Desktop.prototype.show = new Proxy(show, {
    apply(target, desktop: InstanceType<typeof Desktop>, args) {
      Desktop.prototype.show = show
      const { services } = desktop
      const files = services.files
      services.files = () => (connected() ? files() : undefined)
      restoreFiles = () => {
        services.files = files
      }
      return Reflect.apply(target, desktop, args)
    },
  })
  return {
    connect: () => connect(true),
    restore() {
      Desktop.prototype.show = show
      restoreFiles?.()
    },
  }
}

/** Main creates the list, then the second desktop adopts it before Solid settles. */
function observeResults() {
  const frame = document.body.appendChild(document.createElement('iframe'))
  const child = frame.contentDocument!
  const view = child.defaultView!
  const list = child.body.appendChild(document.createElement('div'))
  let owned = false
  let disconnected = false
  view.ResizeObserver = class extends view.ResizeObserver {
    override observe(target: Element) {
      owned = target === list
      super.observe(target)
    }
    override disconnect() {
      disconnected = true
      super.disconnect()
    }
  }
  const stop = createRoot((dispose) => {
    resultWindow(
      () => list,
      () => [],
      () => '',
      () => 0,
    )
    return dispose
  })
  try {
    flush()
  } finally {
    stop()
    frame.remove()
  }
  return { owned, disconnected }
}

const filesDriver = { mountFiles, observeSearch, delayHome, observeResults }
export type FilesPage = typeof window & { filesDriver: typeof filesDriver }
Object.assign(window, { filesDriver })
