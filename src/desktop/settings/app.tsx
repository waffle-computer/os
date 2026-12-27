import { Button } from '@kobalte/core/button'
import { Keyboard, Palette, PanelsTopLeft, Terminal } from '@lucide/solid'
import { createEffect, createSignal, For, Show } from 'solid-js'
import type { LayoutModeValue } from '../../wm'
import { ranges, type Settings } from '../preferences'
import { Appearance } from './appearance'
import { ariaState, Heading, Range, type SettingsView } from './controls'
import { Desktop } from './desktop'
import './settings.css'

export const SettingsPage = {
  Appearance: 'Appearance',
  Desktop: 'Desktop',
  Terminal: 'Terminal',
  Shortcuts: 'Shortcuts',
} as const

export type SettingsPageValue = (typeof SettingsPage)[keyof typeof SettingsPage]

interface SettingsProps {
  model: Settings
  page: SettingsPageValue
  layout: (layout: LayoutModeValue) => void
  lock: () => void
  shortcuts: readonly { title: string; keys: string }[]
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
      <Desktop model={props.model} prefs={prefs()} layout={props.layout} lock={props.lock} />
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
              <h2>{name}</h2>
              {panels[name]()}
            </section>
          )}
        </Show>
      </div>
    </div>
  )
}

function TerminalSettings(props: SettingsView) {
  return (
    <>
      <Heading title='Preview' />
      <div class='settings-terminal'>
        <span>waffle</span> <span>~/Projects</span>
        <br />
        <span>❯ </span>git status
        <br />
        On branch main
      </div>
      <Heading title='JetBrains Mono' />
      <div class='settings-options'>
        <Range
          label='Font size'
          bounds={ranges.font}
          value={props.prefs.font}
          change={(font) => props.model.update({ font })}
        />
      </div>
    </>
  )
}

function Shortcuts(props: Pick<SettingsProps, 'shortcuts'>) {
  return (
    <div class='settings-options'>
      <For each={props.shortcuts}>
        {(shortcut) => (
          <div class='settings-row'>
            <span>{shortcut.title}</span>
            <kbd>{shortcut.keys}</kbd>
          </div>
        )}
      </For>
    </div>
  )
}
