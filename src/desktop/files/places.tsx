import { For } from 'solid-js'
import { HOME_PATH } from '../../session/home/files'
import type { LocationProps } from './types'
import { placeIcon } from './utils/place-icon'

export function Places(props: LocationProps) {
  return (
    <nav class='wf-places' aria-label='Places'>
      <small>Places</small>
      <For each={props.state.places}>
        {(path) => (
          <button
            title={path}
            aria-current={props.state.path === path ? 'true' : 'false'}
            onClick={() => props.openPath(path)}
          >
            {placeIcon(path)}
            <bdi>{path === HOME_PATH ? 'Home' : path.split('/').at(-1)}</bdi>
          </button>
        )}
      </For>
    </nav>
  )
}
