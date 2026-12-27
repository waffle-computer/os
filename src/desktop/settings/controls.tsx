import { Switch } from '@kobalte/core/switch'
import type { LucideIcon } from '@lucide/solid'
import { dynamic } from '@solidjs/web'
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
        <span>{props.detail}</span>
      </Show>
    </header>
  )
}

interface RangeProps {
  icon: LucideIcon
  label: string
  bounds: { min: number; max: number }
  value: number
  change: (value: number) => void
  unit?: string
}

export function Range(props: RangeProps) {
  const Icon = dynamic(() => props.icon)
  const reading = () => props.value + (props.unit ?? ' px')
  const fill = () => (props.value - props.bounds.min) / (props.bounds.max - props.bounds.min)
  return (
    <label class='settings-row'>
      <span class='row-label'>
        <Icon size={16} aria-hidden='true' />
        {props.label}
      </span>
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
  icon: LucideIcon
  detail?: string
  checked: boolean
  change: (checked: boolean) => void
}) {
  const Icon = dynamic(() => props.icon)
  return (
    <Switch
      class='settings-row'
      checked={props.checked}
      onChange={(checked) => props.change(checked)}
    >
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
      <Switch.Label class='row-label'>
        <Icon size={16} aria-hidden='true' />
        {props.label}
      </Switch.Label>
      <Show when={props.detail}>
        <Switch.Description class='row-detail'>{props.detail}</Switch.Description>
      </Show>
      <Switch.Control class='settings-toggle'>
        <Switch.Thumb />
      </Switch.Control>
    </Switch>
  )
}
