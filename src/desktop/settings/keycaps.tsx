import { For, Show } from 'solid-js'

export function Keycaps(props: {
  strokes: readonly { parts: readonly string[]; continuation: boolean }[]
}) {
  return (
    <span class='keycaps' aria-hidden='true'>
      <For each={props.strokes}>
        {(stroke, index) => (
          <span>
            <Show when={index() > 0}>{stroke.continuation ? 'then' : 'or'}</Show>
            <For each={stroke.parts}>{(key) => <kbd>{key}</kbd>}</For>
          </span>
        )}
      </For>
    </span>
  )
}
