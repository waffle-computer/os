import { defaultWindowParts } from '../wm/defaults'
import type { ShellParts } from './host'
import type { BannerAction } from './confirm-bar'
import { mountPrompts, type PromptBuilder, type PromptPresentation } from './prompt-view'

function buttonClass(action: BannerAction): string {
  if (action.danger) return 'wos-btn is-danger'
  if (action.primary) return 'wos-btn is-primary'
  return 'wos-btn'
}

/** In the bundled page the bar precedes the stage, leaving the whole console visible. */
export const defaultPrompt: PromptBuilder = ({ parent, before }) => {
  const doc = parent.ownerDocument
  const root = doc.createElement('div')
  root.className = 'wos-confirm-bar'
  root.setAttribute('role', 'alertdialog')
  root.setAttribute('aria-modal', 'false')
  root.hidden = true
  const copy = doc.createElement('div')
  copy.className = 'wos-confirm-copy'
  const title = doc.createElement('div')
  title.className = 'wos-confirm-title'
  const detail = doc.createElement('div')
  detail.className = 'wos-confirm-detail'
  copy.append(title, detail)
  const actions = doc.createElement('div')
  actions.className = 'wos-confirm-actions'
  root.append(copy, actions)
  parent.insertBefore(root, before ?? null)

  function control(action: BannerAction) {
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = buttonClass(action)
    button.dataset.action = action.id
    button.textContent = action.label
    button.addEventListener('click', () => {
      if (button.isConnected && actions.contains(button)) action.onClick()
    })
    return button
  }

  return {
    root,
    update(prompt) {
      root.hidden = !prompt
      actions.replaceChildren()
      if (!prompt) {
        delete root.dataset.confirmId
        return
      }
      root.dataset.confirmId = prompt.id
      root.setAttribute('aria-label', prompt.title)
      title.textContent = prompt.title
      detail.textContent = prompt.detail ?? ''
      detail.hidden = !prompt.detail
      for (const action of prompt.actions) actions.append(control(action))
    },
    dispose: () => root.remove(),
  }
}

export const defaultPrompts: PromptPresentation = (context, signal) => {
  mountPrompts(context.bar, context, defaultPrompt, signal)
  context.status.subscribe(({ text }) => {
    context.statusElement.textContent = text
  }, signal)
}

export const defaultParts: ShellParts = { ...defaultWindowParts, prompts: defaultPrompts }
