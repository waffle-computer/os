import { Button } from '@kobalte/core/button'
import Keyboard from '@lucide/solid/icons/keyboard'
import Palette from '@lucide/solid/icons/palette'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Terminal from '@lucide/solid/icons/terminal'
import { createSignal, For, Show } from 'solid-js'
import type { Dispatch } from '../../commands/contract'
import type { LayoutModeValue } from '../../wm'
import type { CardPicker } from '../card-picker'
import type { shortcuts } from '../keys'
import { Appearance } from './appearance'
import { ariaState, type SettingsView } from './controls'
import { Desktop } from './desktop'
import { Shortcuts } from './shortcuts'
import { TerminalSettings } from './terminal'
import './settings.css'
import './details.css'

export const SettingsPage = {
  Appearance: 'Appearance',
  Desktop: 'Desktop',
  Terminal: 'Terminal',
  Shortcuts: 'Shortcuts',
} as const

export type SettingsPageValue = (typeof SettingsPage)[keyof typeof SettingsPage]

interface SettingsProps extends SettingsView {
  dispatch: Dispatch
  cards: CardPicker
  page: SettingsPageValue
  layout: (layout: LayoutModeValue) => void
  lock: () => void
  shortcuts: ReturnType<typeof shortcuts>
  phone: boolean
}

const icons = {
  [SettingsPage.Appearance]: Palette,
  [SettingsPage.Desktop]: PanelsTopLeft,
  [SettingsPage.Terminal]: Terminal,
  [SettingsPage.Shortcuts]: Keyboard,
}

export function SettingsApp(props: SettingsProps) {
  const [page, navigate] = createSignal(() => props.page)

  const panels = {
    [SettingsPage.Appearance]: () => (
      <Appearance model={props.model} prefs={props.prefs} dispatch={props.dispatch} />
    ),
    [SettingsPage.Desktop]: () => (
      <Desktop
        model={props.model}
        prefs={props.prefs}
        phone={props.phone}
        cards={props.cards}
        layout={props.layout}
        lock={props.lock}
      />
    ),
    [SettingsPage.Terminal]: () => <TerminalSettings model={props.model} prefs={props.prefs} />,
    [SettingsPage.Shortcuts]: () => <Shortcuts shortcuts={props.shortcuts} />,
  }

  return (
    <div class='waffle-settings' data-motion={String(props.prefs.motion)}>
      <div class='settings-frame'>
        <nav aria-label='Settings'>
          <For each={Object.values(SettingsPage)}>
            {(name) => {
              const Icon = icons[name]
              return (
                <Button aria-current={ariaState(page() === name)} onClick={() => navigate(name)}>
                  <Icon size={17} aria-hidden='true' />
                  <span>{name}</span>
                </Button>
              )
            }}
          </For>
        </nav>
        <Show when={page()} keyed>
          {(name) => (
            <section class='settings-panel' aria-label={name}>
              <h2 class='sr-only'>{name}</h2>
              {panels[name]()}
            </section>
          )}
        </Show>
      </div>
    </div>
  )
}
