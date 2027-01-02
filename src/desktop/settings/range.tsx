import type { LucideIcon } from '@lucide/solid'
import { dynamic } from '@solidjs/web'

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
