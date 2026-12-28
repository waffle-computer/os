import { For, Show, onSettled } from 'solid-js'
import AppWindow from '@lucide/solid/icons/app-window'
import GripVertical from '@lucide/solid/icons/grip-vertical'
import Plus from '@lucide/solid/icons/plus'
import X from '@lucide/solid/icons/x'
import { desktopNumber } from './actions'
import type { Desktop } from './shell'
import type { WindowView } from '../wm'

const DRAG_DISTANCE = 6
const PERCENT = 100
type Destination = (id: string, index: number) => void

function stopDragClick(event: MouseEvent) {
  // Keyboard activation has no click count.
  if (event.detail) event.stopImmediatePropagation()
}

function drag(press: PointerEvent, owner: AbortSignal | undefined, drop: Destination) {
  if (!owner || owner.aborted || !press.isPrimary || press.button !== 0) return
  const node = press.currentTarget as HTMLElement
  // A cancelled drag may have produced no click.
  node.removeEventListener('click', stopDragClick, true)
  const doc = node.ownerDocument
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const [x, y] = [press.clientX, press.clientY]
  node.setPointerCapture(press.pointerId)
  let destination: HTMLElement | null = null
  let moved = false
  const mark = (to: HTMLElement | null) => {
    if (to === destination) return
    destination?.removeAttribute('data-drop')
    destination = to
    if (to) to.dataset.drop = 'true'
  }
  const cancel = () => {
    mark(null)
    node.style.removeProperty('translate')
    delete node.dataset.held
    lifetime.abort()
  }
  const targetAt = (e: PointerEvent) =>
    doc
      .elementsFromPoint(e.clientX, e.clientY)
      .find(
        (n): n is HTMLElement => n instanceof HTMLElement && n.hasAttribute('data-workspace'),
      ) ?? null
  node.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerId !== press.pointerId) return
      const dx = e.clientX - x,
        dy = e.clientY - y
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_DISTANCE) return
        moved = true
        node.dataset.held = 'true'
        // After capture loss the native click can arrive before pointerup.
        node.addEventListener('click', stopDragClick, { capture: true, once: true, signal: owner })
      }
      node.style.translate = dx + 'px ' + dy + 'px'
      mark(targetAt(e))
    },
    { signal },
  )
  const finish = (target: HTMLElement | null) => {
    if (signal.aborted) return
    cancel()
    if (!moved || !node.isConnected) return
    if (target?.dataset.workspace) drop(target.dataset.workspace, Number(target.dataset.index))
  }
  // The last mouse move can lose capture before release over a different card.
  doc.addEventListener(
    'pointerup',
    (e) => {
      if (e.pointerId === press.pointerId) finish(targetAt(e))
    },
    { signal, capture: true },
  )
  node.addEventListener(
    'lostpointercapture',
    (e) => {
      if (e.pointerType !== 'mouse' || e.buttons) return cancel()
      requestAnimationFrame(() => requestAnimationFrame(() => finish(destination)))
    },
    { signal },
  )
  node.addEventListener('pointercancel', cancel, { signal })
  doc.defaultView?.addEventListener('blur', cancel, { signal })
}

function thumbnail(w: WindowView, width: number, height: number) {
  const { rect } = w
  const percent = (n: number, dim: number) => (n / Math.max(dim, 1)) * PERCENT + '%'
  return {
    width: percent(rect.width, width),
    height: percent(rect.height, height),
    left: percent(rect.x, width),
    top: percent(rect.y, height),
    'z-index': String(w.zIndex),
  }
}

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
                      <span
                        style={thumbnail(
                          windowById(id),
                          output().viewport.width,
                          output().viewport.height,
                        )}
                      >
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
