import { createSignal } from 'solid-js'
import { isDev, render } from '@solidjs/web'
import { createRuntime } from '@waffle-os/runtime'
import { desktopFiles, Kind } from '../src/session/home/files'
import { FilesApp, FilesModel } from '../src/desktop/files'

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
export async function mountFiles() {
  if (!isDev) throw new Error('The Files smoke test needs a Solid development build.')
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
    create: undefined,
    rename: undefined,
    removeFolder: undefined,
  })
  setup.defer(() => second.dispose())
  const firstCount = subscriptions(first)
  const secondCount = subscriptions(second)
  const host = document.querySelector('main')!
  const [current, setCurrent] = createSignal(first)
  const unmount = render(() => <FilesApp model={current()} />, host)
  setup.defer(unmount)
  const lifetime = setup.move()
  return {
    add: (name: string) => fs.mkdirp('/first/' + name),
    replace() {
      setCurrent(second)
    },
    subscriptions: () => [firstCount(), secondCount()],
    dispose: () => lifetime.disposeAsync(),
  }
}
