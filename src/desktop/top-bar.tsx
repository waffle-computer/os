import { createMemo, For, Show } from 'solid-js'
import ClipboardCopy from '@lucide/solid/icons/clipboard-copy'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Shrink from '@lucide/solid/icons/shrink'
import { Panel } from './contracts'
import { desktopNumber, type WindowTarget } from './actions'
import { formatTime, now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'
import { preserveWindowFocus } from './tasks'

function Clock(props: { clock24: boolean }) {
  const date = now()
  return (
    <div class='desktop-time flex items-center'>
      <span class='desktop-day'>{today(date())}</span>
      <span>{formatTime(date(), props.clock24)}</span>
    </div>
  )
}

export function TopBar(props: { desktop: Desktop }) {
  const output = () => props.desktop.spaces.output()
  const clock24 = createMemo(() => props.desktop.services.prefs.clock24)
  const fullScreen = createMemo(() => props.desktop.spaces.fullScreenTarget(), {
    equals: (previous, next) => previous?.key === next?.key,
  })
  function exitFullScreen(target: WindowTarget) {
    const d = props.desktop
    if (d.spaces.exitFullScreen(d.doc, target)) d.services.restoreFocus()
  }
  return (
    <header class='desktop-strip desktop-top'>
      <div class='flex min-w-0 items-center'>
        <button
          aria-label='Waffle OS menu'
          aria-haspopup='menu'
          aria-expanded={props.desktop.panel() === Panel.System ? 'true' : 'false'}
          onClick={() => props.desktop.show(Panel.System)}
        >
          <WaffleMark size={18} />
        </button>
        <button
          aria-label='All workspaces'
          title='All workspaces'
          onClick={() => props.desktop.show(Panel.Workspaces)}
        >
          <PanelsTopLeft size={16} />
        </button>
        <Show when={!props.desktop.spaces.compact()}>
          <div class='space-tabs flex min-w-0 items-center'>
            <For each={output().workspaces.map((s) => s.id)}>
              {(id, index) => (
                <button
                  aria-label={desktopNumber(index())}
                  aria-current={output().activeWorkspaceId === id ? 'true' : undefined}
                  onMouseDown={preserveWindowFocus}
                  onClick={() => props.desktop.spaces.select(id)}
                >
                  {index() + 1}
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
      <div class='flex items-center'>
        <Show when={props.desktop.services.system?.clipboardPending()}>
          <button
            aria-label='Copy to clipboard'
            title='Copy to clipboard'
            onClick={() => props.desktop.services.system?.confirmClipboard()}
          >
            <ClipboardCopy size={17} />
          </button>
        </Show>
        <Show when={fullScreen()} keyed>
          {(target) => (
            <button
              aria-label='Exit full screen'
              title='Exit full screen'
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => exitFullScreen(target)}
            >
              <Shrink size={17} />
            </button>
          )}
        </Show>
        <Clock clock24={clock24()} />
      </div>
    </header>
  )
}
