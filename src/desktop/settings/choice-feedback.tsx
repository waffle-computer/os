import LoaderCircle from '@lucide/solid/icons/loader-circle'
import { Show } from 'solid-js'
import { Tick } from './tick'

export function ChoiceFeedback(props: { selected: boolean; busy: boolean; failed: boolean }) {
  return (
    <>
      <Show when={props.busy || props.failed}>
        <span class='choice-feedback' aria-hidden='true'>
          <Show when={props.busy} fallback='Retry'>
            <LoaderCircle size={17} /> Loading
          </Show>
        </span>
      </Show>
      <Show when={props.selected}>
        <Tick />
      </Show>
    </>
  )
}
