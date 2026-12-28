import { Button } from '@kobalte/core/button'
import ALargeSmall from '@lucide/solid/icons/a-large-small'
import Keyboard from '@lucide/solid/icons/keyboard'
import Palette from '@lucide/solid/icons/palette'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Terminal from '@lucide/solid/icons/terminal'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { bindTerminalFont } from '../../terminal/appearance'
import type { LayoutModeValue } from '../../wm'
import type { CardPicker } from '../card-picker'
import type { shortcuts } from '../keys'
import { ranges, type Settings } from '../preferences'
import { desktopFont } from '../themes/colors'
import { Appearance } from './appearance'
import { ariaState, Range, type SettingsView } from './controls'
import { Desktop } from './desktop'
import { Shortcuts } from './shortcuts'
import './settings.css'
import './details.css'

export const SettingsPage = {
  Appearance: 'Appearance',
  Desktop: 'Desktop',
  Terminal: 'Terminal',
  Shortcuts: 'Shortcuts',
} as const

export type SettingsPageValue = (typeof SettingsPage)[keyof typeof SettingsPage]

interface SettingsProps {
  model: Settings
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
  const [prefs, sync] = createSignal(() => props.model.snapshot())
  createEffect(
    () => props.model,
    (model) => model.follow(sync),
  )

  const panels = {
    [SettingsPage.Appearance]: () => <Appearance model={props.model} prefs={prefs()} />,
    [SettingsPage.Desktop]: () => (
      <Desktop
        model={props.model}
        prefs={prefs()}
        phone={props.phone}
        cards={props.cards}
        layout={props.layout}
        lock={props.lock}
      />
    ),
    [SettingsPage.Terminal]: () => <TerminalSettings model={props.model} prefs={prefs()} />,
    [SettingsPage.Shortcuts]: () => <Shortcuts shortcuts={props.shortcuts} />,
  }

  return (
    <div class='waffle-settings' data-motion={String(prefs().motion)}>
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

function TerminalSettings(props: SettingsView) {
  let sample!: HTMLDivElement
  const font = createMemo(() => props.prefs.font)
  createEffect(font, (size) => bindTerminalFont(sample, desktopFont(size)))
  return (
    <>
      <header class='font-heading'>
        <h3>JetBrains Mono</h3>
        <span>{font()} px</span>
      </header>
      <div
        class='settings-terminal'
        role='group'
        aria-label='Terminal font preview'
        ref={(el) => {
          sample = el
        }}
        style={{ '--max-font': ranges.font.max + 'px' }}
      >
        <div>
          ABCDEFGHIJKLM
          <wbr />
          NOPQRSTUVWXYZ
        </div>
        <div>
          abcdefghijklm
          <wbr />
          nopqrstuvwxyz
        </div>
        <div>0123456789</div>
        <div class='similar-glyphs'>{'0Oo  1Il|  2Z  5S  8B'}</div>
        <div>{'()[]{} <> /\\ :; ,.'}</div>
      </div>
      <div class='settings-options'>
        <Range
          icon={ALargeSmall}
          label='Font size'
          bounds={ranges.font}
          value={font()}
          change={(font) => props.model.update({ font })}
        />
      </div>
    </>
  )
}
