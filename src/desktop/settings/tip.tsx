import { Tooltip } from '@kobalte/core/tooltip'
import type { JSX } from '@solidjs/web'
import { ariaState } from './controls'

interface TipProps {
  name: string
  tip?: string
  action: () => void
  selected?: boolean
  class?: string
  children: JSX.Element
}

export function TipButton(props: TipProps) {
  let trigger!: HTMLButtonElement
  return (
    <Tooltip
      openDelay={280}
      closeDelay={90}
      skipDelayDuration={350}
      placement='top'
      gutter={8}
      overflowPadding={8}
    >
      <Tooltip.Trigger
        ref={(el) => {
          trigger = el
        }}
        type='button'
        class={props.class}
        aria-label={props.name}
        aria-pressed={props.selected === undefined ? undefined : ariaState(props.selected)}
        onClick={() => props.action()}
      >
        {props.children}
      </Tooltip.Trigger>
      <Tooltip.Portal mount={trigger.closest<HTMLElement>('.desktop-surface') ?? undefined}>
        <Tooltip.Content class='settings-tip'>{props.tip ?? props.name}</Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip>
  )
}
