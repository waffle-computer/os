import { Show } from 'solid-js'
import { Tooltip } from '@kobalte/core/tooltip'
import type { JSX } from '@solidjs/web'
import type { Desktop } from './shell'

export function TaskTip(props: {
  desktop: Desktop
  label: string
  hint?: string
  shortcut?: string
  children: JSX.Element
}) {
  return (
    <Tooltip placement='top' gutter={10} openDelay={280} closeDelay={90} skipDelayDuration={350}>
      {props.children}
      <Tooltip.Portal mount={props.desktop.stage.parentElement!}>
        <Tooltip.Content class='app-tip'>
          <bdi>{props.label}</bdi>
          <Show when={props.hint}>
            <small>{props.hint}</small>
          </Show>
          <Show when={props.shortcut}>
            <kbd>{props.shortcut}</kbd>
          </Show>
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip>
  )
}
