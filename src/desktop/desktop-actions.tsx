import { createMemo, For, Show } from 'solid-js'
import { Monitor, SquarePlus, SendHorizontal } from '@lucide/solid'
import { MENU_ITEM_TAB_INDEX } from '../ui/shell/menu-navigation'
import { Panel } from './contracts'
import type { Desktop } from './shell'

export function DesktopActions({ desktop: d }: { desktop: Desktop }) {
  const desktops = d.services.desktops
  if (!desktops) return
  const links = createMemo(() => desktops.links(d.spaces.output().recentIds[0]))
  function run(action: () => void) {
    if (d.signal.aborted || d.activePanel() !== Panel.System) return
    d.dismiss(false)
    if (!d.signal.aborted && !d.activePanel() && !d.spaces.phone()) action()
  }
  return (
    <Show when={!d.spaces.phone()}>
      <Show when={desktops.open}>
        <button
          role='menuitem'
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={(event) => run(() => desktops.open?.(event))}
        >
          <SquarePlus size={16} />
          Open desktop
        </button>
      </Show>
      <For each={links()} keyed={(link) => link.id}>
        {(link) => (
          <>
            <button
              role='menuitem'
              tabindex={MENU_ITEM_TAB_INDEX}
              onClick={() => run(link().focus)}
            >
              <Monitor size={16} />
              Show {link().name}
            </button>
            <Show when={link().move} keyed>
              {(move) => (
                <button role='menuitem' tabindex={MENU_ITEM_TAB_INDEX} onClick={() => run(move)}>
                  <SendHorizontal size={16} />
                  Move terminal to {link().name}
                </button>
              )}
            </Show>
          </>
        )}
      </For>
    </Show>
  )
}
