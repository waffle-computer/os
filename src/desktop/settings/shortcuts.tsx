import { For } from 'solid-js'
import type { shortcuts } from '../keys'
import { Heading } from './controls'
import { Keycaps } from './keycaps'
import './shortcuts.css'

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
