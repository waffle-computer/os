import { Button } from '@kobalte/core/button'
import { Lock } from '@lucide/solid'
import { For } from 'solid-js'
import { LayoutMode, type LayoutModeValue } from '../../wm'
import { ariaState, Heading, Toggle, type SettingsView } from './controls'

const layouts = [LayoutMode.Floating, LayoutMode.Tiling, LayoutMode.Scrolling]
const choices = {
  [LayoutMode.Floating]: {
    name: 'Floating',
    hint: 'Drag a window to an edge to fill half the desktop.',
  },
  [LayoutMode.Tiling]: {
    name: 'Tiling',
    hint: 'New windows split the active tile. Drag a title bar onto another window to swap them.',
  },
  [LayoutMode.Scrolling]: {
    name: 'Scrolling',
    hint: 'Windows open side by side. Scroll sideways or focus a window to bring it into view.',
  },
}

interface DesktopProps extends SettingsView {
  layout: (layout: LayoutModeValue) => void
  lock: () => void
}

export function Desktop(props: DesktopProps) {
  return (
    <>
      <Heading title='Window layout' detail='All workspaces' />
      <div class='settings-layouts'>
        <For each={layouts}>
          {(mode) => (
            <Button
              aria-pressed={ariaState(mode === props.prefs.layout)}
              onClick={() => props.layout(mode)}
            >
              <span class='settings-preview' data-layout={mode} aria-hidden='true'>
                <span />
                <span />
                <span />
              </span>
              {choices[mode].name}
            </Button>
          )}
        </For>
      </div>
      <p>{choices[props.prefs.layout].hint}</p>
      <Heading title='Preferences' />
      <div class='settings-options'>
        <Toggle
          label='24-hour clock'
          checked={props.prefs.clock24}
          change={(clock24) => props.model.update({ clock24 })}
        />
        <Toggle
          label='Animate windows'
          checked={props.prefs.motion}
          change={(motion) => props.model.update({ motion })}
        />
      </div>
      <Heading title='Lock screen' />
      <div class='settings-options'>
        <Button class='settings-row' onClick={() => props.lock()}>
          <span>Lock screen</span>
          <Lock size={16} aria-hidden='true' />
        </Button>
      </div>
      <p>The lock screen hides this desktop. It does not protect your files.</p>
    </>
  )
}
