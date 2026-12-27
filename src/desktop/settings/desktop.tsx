import { Button } from '@kobalte/core/button'
import { Clock, Lock, Wind } from '@lucide/solid'
import { For, Show } from 'solid-js'
import { LayoutMode, type LayoutModeValue } from '../../wm'
import { layouts, layoutTitles } from '../actions'
import { formatTime, now } from '../clock'
import { Heading, Toggle, type SettingsView } from './controls'
import { TipButton } from './tip'

const hints = {
  [LayoutMode.Floating]: 'Drag a window to an edge to snap it',
  [LayoutMode.Tiling]: 'Drag a title bar onto another window to swap them',
  [LayoutMode.Scrolling]: 'Scroll sideways between windows',
}
const phoneHint = 'Phones show one app at a time.'

interface DesktopProps extends SettingsView {
  layout: (layout: LayoutModeValue) => void
  phone: boolean
  lock: () => void
}

export function Desktop(props: DesktopProps) {
  const date = now()
  return (
    <>
      <Heading title='Window layout' detail={props.phone ? 'On desktop' : 'All workspaces'} />
      <div class='settings-layouts'>
        <For each={layouts}>
          {(mode) => (
            <TipButton
              name={layoutTitles[mode]}
              selected={mode === props.prefs.layout}
              action={() => props.layout(mode)}
              tip={props.phone ? phoneHint : hints[mode]}
            >
              <span class='settings-preview' data-layout={mode} aria-hidden='true'>
                <span />
                <span />
                <span />
              </span>
              {layoutTitles[mode]}
            </TipButton>
          )}
        </For>
      </div>
      <Show when={props.phone}>
        <p>{phoneHint}</p>
      </Show>
      <div class='settings-options'>
        <Toggle
          label='24-hour clock'
          icon={Clock}
          detail={formatTime(date(), props.prefs.clock24)}
          checked={props.prefs.clock24}
          change={(clock24) => props.model.update({ clock24 })}
        />
        <Toggle
          label='Animate windows'
          icon={Wind}
          checked={props.prefs.motion}
          change={(motion) => props.model.update({ motion })}
        />
        <Button class='settings-row lock-row' onClick={props.lock}>
          <span class='row-label'>
            <Lock size={16} aria-hidden='true' />
            Lock screen
          </span>
          <span class='row-detail'>Files remain accessible</span>
        </Button>
      </div>
    </>
  )
}
