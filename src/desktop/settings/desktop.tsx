import { Button } from '@kobalte/core/button'
import Clock from '@lucide/solid/icons/clock'
import Lock from '@lucide/solid/icons/lock'
import Wind from '@lucide/solid/icons/wind'
import { For } from 'solid-js'
import { CARD_LOOK_LABELS, CARD_LOOKS_TITLE } from '../../ui/shell/card-look'
import { CardLook, LayoutMode, type LayoutModeValue } from '../../wm'
import { layouts, layoutTitles } from '../actions'
import type { CardPicker } from '../card-picker'
import { formatTime, now } from '../clock'
import { Heading, Toggle, type SettingsView } from './controls'
import { TipButton } from './tip'
import { reducedMotion } from './reduced-motion'

const hints = {
  [LayoutMode.Floating]: 'Drag a window to an edge to snap it',
  [LayoutMode.Tiling]: 'Drag a title bar onto another window to swap them',
  [LayoutMode.Scrolling]: 'Scroll sideways between windows',
}

interface DesktopProps extends SettingsView {
  layout: (layout: LayoutModeValue) => void
  phone: boolean
  cards: CardPicker
  lock: () => void
}

export function Desktop(props: DesktopProps) {
  const date = now()
  const reduced = reducedMotion()
  const modes = layouts.map((id) => ({
    id,
    name: layoutTitles[id],
    tip: hints[id],
    choose: () => props.layout(id),
  }))
  const cards = Object.values(CardLook).map((id) => ({
    id,
    name: CARD_LOOK_LABELS[id],
    tip: undefined,
    choose: () => props.cards.choose(id),
  }))
  const selected = () => (props.phone ? props.cards.current() : props.prefs.layout)
  return (
    <>
      <Heading
        title={props.phone ? CARD_LOOKS_TITLE : 'Window layout'}
        detail={props.phone ? 'App overview' : 'All workspaces'}
      />
      <div class='settings-layouts'>
        <For each={props.phone ? cards : modes}>
          {(mode) => (
            <TipButton
              name={mode.name}
              selected={mode.id === selected()}
              action={mode.choose}
              tip={mode.tip}
            >
              <span class='settings-preview' data-layout={mode.id} aria-hidden='true'>
                <span />
                <span />
                <span />
              </span>
              {mode.name}
            </TipButton>
          )}
        </For>
      </div>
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
          detail={
            props.prefs.motion && reduced() ? 'Reduced motion is on for this device' : undefined
          }
          icon={Wind}
          checked={props.prefs.motion}
          change={(motion) => props.model.update({ motion })}
        />
        <Button class='settings-row lock-row' onClick={() => props.lock()}>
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
