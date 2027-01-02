import { createMemo, onSettled } from 'solid-js'
import type { NavigationProps } from './types'

export function Filter(props: NavigationProps) {
  let input!: HTMLInputElement
  const filter = createMemo(() => props.state.filter)
  onSettled(() => {
    input.focus()
  })
  return (
    <input
      type='search'
      aria-label='Filter this folder'
      placeholder='Filter this folder'
      ref={(element) => {
        input = element
      }}
      value={filter()}
      onInput={(event) => props.model.setFilter(event.currentTarget.value)}
    />
  )
}
