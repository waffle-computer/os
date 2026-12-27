import { For, Show } from 'solid-js'
import type { shortcuts } from '../keys'
import { Heading } from './controls'
import './shortcuts.css'

function Keycaps(props: {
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

export function Shortcuts(props: { shortcuts: ReturnType<typeof shortcuts> }) {
  return (
    <div class='shortcut-groups'>
      <For each={props.shortcuts}>
        {(group) => (
          <>
            <Heading title={group.name} />
            <dl class='settings-options'>
              <For each={group.rows}>
                {(row) => (
                  <div>
                    <dt>{row.title}</dt>
                    <dd>
                      <span class='sr-only'>{row.label}</span>
                      <Keycaps strokes={row.strokes} />
                    </dd>
                  </div>
                )}
              </For>
            </dl>
          </>
        )}
      </For>
    </div>
  )
}
