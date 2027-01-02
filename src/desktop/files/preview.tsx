import { onSettled } from 'solid-js'

export function Preview(props: { name: string; text: string; canFocus?: () => boolean }) {
  let element!: HTMLElement
  onSettled(() => {
    const doc = element.ownerDocument
    if (!element.isConnected || !doc.hasFocus() || props.canFocus?.() === false) return
    // Removing the file button leaves focus on the body. Respect a newer focus choice.
    const { activeElement, body } = doc
    if (activeElement === body || activeElement?.contains(element))
      element.focus({ preventScroll: true })
  })
  return (
    <section
      class='wf-preview'
      aria-label={props.name}
      tabindex={-1}
      ref={(node) => {
        element = node
      }}
    >
      <strong>
        <bdi>{props.name}</bdi>
      </strong>
      <pre>{props.text}</pre>
    </section>
  )
}
