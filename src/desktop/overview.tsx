import { For, Show, onSettled } from 'solid-js'
import AppWindow from '@lucide/solid/icons/app-window'
import GripVertical from '@lucide/solid/icons/grip-vertical'
import Plus from '@lucide/solid/icons/plus'
import X from '@lucide/solid/icons/x'
import { desktopNumber } from './actions'
import type { Desktop } from './shell'
import { drag, thumbnail } from './utils/overview'

export function Overview(props: { desktop: Desktop }) {
  let owner: AbortSignal | undefined
  onSettled(() => {
    const controller = new AbortController()
    owner = controller.signal
    return () => controller.abort()
  })
  const spaces = () => props.desktop.spaces
  const output = () => spaces().output()
  const windowById = (id: string) => spaces().frame().windows.get(id)!
  const name = (id: string) => windowById(id).appId || windowById(id).label
  const select = (id: string) => {
    props.desktop.dismiss()
    spaces().select(id)
  }
  const focus = (id: string) => {
    props.desktop.dismiss()
    spaces().focus(id)
  }
  const dragWindow = (event: PointerEvent, id: string) => {
    const source = spaces()
    const target = source.capture(id)
    drag(event, owner, (to) => {
      if (target.current()) source.move(target.id, to)
    })
  }
  return (
    <section class='spaces' role='dialog' aria-label='Workspaces'>
      <div class='spaces-actions'>
        <h2>Workspaces</h2>
        <button onClick={() => spaces().add()}>
          <Plus size={16} />
          New workspace
        </button>
        <button aria-label='Done' onClick={() => props.desktop.dismiss()}>
          <X size={19} />
        </button>
      </div>
      <div class='space-grid'>
        <For each={output().workspaces} keyed={(space) => space.id}>
          {(space, index) => (
            <div
              class='space'
              data-workspace={space().id}
              data-index={index()}
              data-current={space().id === output().activeWorkspaceId}
            >
              <div class='space-header'>
                <button
                  class='space-handle'
                  onPointerDown={(e) => drag(e, owner, (_, to) => spaces().reorder(space().id, to))}
                  onClick={() => select(space().id)}
                >
                  <GripVertical size={15} />
                  {desktopNumber(index())}
                </button>
                <Show when={!space().windowIds.length && output().workspaces.length > 1}>
                  <button
                    aria-label={'Remove ' + desktopNumber(index())}
                    onClick={() => spaces().remove(space().id)}
                  >
                    <X size={15} />
                  </button>
                </Show>
              </div>
              <button
                class='space-preview'
                aria-label={'Open ' + desktopNumber(index())}
                onClick={() => select(space().id)}
              >
                <For each={space().windowIds}>
                  {(id) => (
                    <Show when={!windowById(id).minimized}>
                      <span style={thumbnail(windowById(id), output())}>
                        <AppWindow size={18} />
                        {name(id)}
                      </span>
                    </Show>
                  )}
                </For>
              </button>
              <div class='space-clients'>
                <For each={space().windowIds} fallback={<span>Empty desktop</span>}>
                  {(id) => (
                    <button
                      class='space-handle'
                      title={windowById(id).label}
                      onClick={() => focus(id)}
                      onPointerDown={(e) => dragWindow(e, id)}
                    >
                      {name(id)}
                    </button>
                  )}
                </For>
              </div>
            </div>
          )}
        </For>
      </div>
      <p>Drag a desktop title to reorder it. Drag an app name to move its window.</p>
    </section>
  )
}
