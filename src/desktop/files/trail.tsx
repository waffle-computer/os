import ChevronRight from '@lucide/solid/icons/chevron-right'
import House from '@lucide/solid/icons/house'
import { createMemo, For, Show } from 'solid-js'
import { HOME_PATH } from '../../session/home/files'
import type { NavigationProps } from './types'

export function Trail(props: NavigationProps) {
  const folder = createMemo(() => props.state.path)
  const paths = createMemo(() =>
    folder()
      .split('/')
      .map((_, i, all) => all.slice(0, i + 1).join('/')),
  )
  return (
    <nav class='wf-trail' aria-label='Current folder'>
      <For each={paths()}>
        {(path) => (
          <>
            <Show when={path !== HOME_PATH}>
              <ChevronRight size={12} />
            </Show>
            <button
              title={path}
              aria-label={'Go to ' + path}
              onClick={() => void props.model.open(path)}
            >
              {path === HOME_PATH ? <House size={15} /> : <bdi>{path.split('/').at(-1)}</bdi>}
            </button>
          </>
        )}
      </For>
    </nav>
  )
}
