import { Show } from 'solid-js'
import type { Preferences, Settings } from '../preferences'

export { Range } from './range'
export { Toggle } from './toggle'
export { ariaState } from './utils'

export interface SettingsView {
  model: Settings
  prefs: Preferences
}

export function Heading(props: { title: string; detail?: string }) {
  return (
    <header>
      <h3>{props.title}</h3>
      <Show when={props.detail}>
        <span>{props.detail}</span>
      </Show>
    </header>
  )
}
