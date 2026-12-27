import { For, Show } from 'solid-js'
import type { shortcuts } from '../keys'
import { Heading } from './controls'
import './shortcuts.css'

function Keycaps(props: { chords: readonly (readonly string[])[] }) {
  return (
    <span class='keycaps' aria-hidden='true'>
      <For each={props.chords}>
        {(chord, index) => (
          <span>
            <Show when={index() > 0}>or</Show>
            <For each={chord}>{(key) => <kbd>{key}</kbd>}</For>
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
                      <Keycaps chords={row.chords} />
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
