import { onSettled } from 'solid-js'
import type { AppName } from './contracts'
import './client-failure.css'

interface ClientFailureProps {
  readonly app: AppName
  readonly root: HTMLElement
  reset(): void
  canFocus(): boolean
  restoreFocus(): void
}

export function ClientFailure(props: ClientFailureProps) {
  let button!: HTMLButtonElement

  function mayRestore() {
    const { root } = props
    const doc = root.ownerDocument
    return (
      root.isConnected &&
      doc.hasFocus() &&
      props.canFocus() &&
      (doc.activeElement === doc.body || doc.activeElement === root)
    )
  }

  onSettled(() => {
    if (mayRestore()) button.focus({ preventScroll: true })
    return restoreClient
  })

  // Either Retry or a later model update can replace the fallback.
  function restoreClient() {
    onSettled(() => {
      if (!button.isConnected && mayRestore()) props.restoreFocus()
    })
  }

  function retry() {
    if (!button.isConnected || !props.root.contains(button) || !props.canFocus()) return
    props.reset()
  }

  return (
    <div class='desktop-client-failure'>
      <p role='alert'>{props.app} couldn’t display this window.</p>
      <button
        type='button'
        ref={(el) => {
          button = el
        }}
        onClick={retry}
      >
        Retry view
      </button>
    </div>
  )
}
