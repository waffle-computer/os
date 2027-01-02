import { Switch } from '@kobalte/core/switch'
import type { LucideIcon } from '@lucide/solid'
import { dynamic } from '@solidjs/web'
import { Show } from 'solid-js'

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
