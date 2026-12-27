import { Switch } from '@kobalte/core/switch'
import { Show } from 'solid-js'
import type { Preferences, Settings } from '../preferences'

export interface SettingsView {
  model: Settings
  prefs: Preferences
}

export function ariaState(active: boolean) {
  return active ? 'true' : 'false'
}

export function Heading(props: { title: string; detail?: string }) {
  return (
    <header>
      <h3>{props.title}</h3>
      <Show when={props.detail}>
        <span title={props.detail}>{props.detail}</span>
      </Show>
    </header>
  )
}

interface RangeProps {
  label: string
  bounds: { min: number; max: number }
  value: number
  change: (value: number) => void
  unit?: string
}

export function Range(props: RangeProps) {
  const reading = () => props.value + (props.unit ?? ' px')
  const fill = () => (props.value - props.bounds.min) / (props.bounds.max - props.bounds.min)
  return (
    <label class='settings-row'>
      <span>{props.label}</span>
      <input
        type='range'
        min={props.bounds.min}
        max={props.bounds.max}
        value={props.value}
        aria-label={props.label}
        aria-valuetext={reading()}
        style={{ '--fill': fill() * 100 + '%' }}
        onInput={(event) => props.change(event.currentTarget.valueAsNumber)}
      />
      <span class='settings-reading' aria-hidden='true'>
        {reading()}
      </span>
    </label>
  )
}

export function Toggle(props: {
  label: string
  checked: boolean
  change: (checked: boolean) => void
}) {
  return (
    <Switch class='settings-row' checked={props.checked} onChange={props.change}>
      <Switch.Input
        style={{
          inset: '0',
          width: '100%',
          height: '100%',
          margin: '0',
          clip: 'auto',
          'clip-path': 'none',
          opacity: '0',
          'z-index': '1',
          cursor: 'pointer',
        }}
      />
      <Switch.Label>{props.label}</Switch.Label>
      <Switch.Control class='settings-toggle'>
        <Switch.Thumb />
      </Switch.Control>
    </Switch>
  )
}
