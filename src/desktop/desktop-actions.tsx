import { createMemo, For, Show } from 'solid-js'
import Monitor from '@lucide/solid/icons/monitor'
import SendHorizontal from '@lucide/solid/icons/send-horizontal'
import SquarePlus from '@lucide/solid/icons/square-plus'
import { MENU_ITEM_TAB_INDEX } from '../ui/shell/menu-navigation'
import { Panel } from './contracts'
import type { Desktop } from './shell'

export function DesktopActions(props: { desktop: Desktop }) {
  const desktops = () => props.desktop.services.desktops
  const links = createMemo(() => desktops()?.links(props.desktop.spaces.output().recentIds[0]))
  function run(action: () => void | Promise<boolean>) {
    const d = props.desktop
    if (d.signal.aborted || d.activePanel() !== Panel.System) return
    d.dismiss(false)
    if (d.signal.aborted || d.activePanel() || d.spaces.phone()) return
    const transfer = action()
    if (transfer)
      d.perform(
        transfer.then((moved) => {
          if (!moved) d.notice('Could not move window.')
        }),
      )
  }
  return (
    <Show when={desktops() && !props.desktop.spaces.phone()}>
      <Show when={desktops()?.open}>
        <button
          role='menuitem'
          tabindex={MENU_ITEM_TAB_INDEX}
          onClick={(event) => run(() => desktops()?.open?.(event))}
        >
          <SquarePlus size={16} />
          Open desktop
        </button>
      </Show>
      <For each={links()} keyed={(link) => link.id}>
        {(link) => {
          // Terminal actions are stable. Guest actions capture the registration on each frame.
          const choice = createMemo(link, {
            equals: (a, b) => (a.moveKey ?? a.move) === (b.moveKey ?? b.move),
          })
          return (
            <>
              <button
                role='menuitem'
                tabindex={MENU_ITEM_TAB_INDEX}
                onClick={() => run(link().focus)}
              >
                <Monitor size={16} />
                Show {link().name}
              </button>
              <Show when={choice().move} keyed>
                {(move) => (
                  <button role='menuitem' tabindex={MENU_ITEM_TAB_INDEX} onClick={() => run(move)}>
                    <SendHorizontal size={16} />
                    {link().moveLabel}
                  </button>
                )}
              </Show>
            </>
          )
        }}
      </For>
    </Show>
  )
}
