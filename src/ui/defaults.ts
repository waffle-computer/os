import { ShellReadiness } from '../session/shell-startup'
import type { TouchKeysBuilder } from './accessory'
import { noControls } from './shell/controls'
import { defaultLauncher } from './shell/default-launcher'
import { defaultTopBar } from './shell/top-bar'
import type { ConsoleBuilder, EmptyHintBuilder } from './shell/parts'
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
  const { statusElement } = context
  const progress = 'data-booting'
  const previous = statusElement.hasAttribute(progress)
  signal.addEventListener('abort', () => statusElement.toggleAttribute(progress, previous), {
    once: true,
  })
  context.status.subscribe(({ text, booting }) => {
    statusElement.textContent = text
    statusElement.toggleAttribute(progress, Boolean(booting))
  }, signal)
}

export { defaultLauncher, defaultTopBar }

const NO_WINDOWS = 'No windows open'

export const defaultEmptyHint: EmptyHintBuilder = ({ slot, bind }) => {
  slot.className = 'wos-desktop-hint'
  const doc = slot.ownerDocument
  const text = doc.createElement('p')
  const open = doc.createElement('button')
  open.type = 'button'
  open.className = 'wos-btn'
  open.textContent = 'New terminal'
  slot.append(text, open)
  bind.newTerminal(open)
  return {
    update({ readiness, status }) {
      const line = readiness === ShellReadiness.Ended ? status : NO_WINDOWS
      if (text.textContent !== line) text.textContent = line
    },
    dispose: () => slot.replaceChildren(),
  }
}

/** Console mode leaves the stage to its terminal. */
export const defaultConsoleMode: ConsoleBuilder = noControls

const keys = [
  ['Esc', 'Escape'],
  ['Tab', 'Tab'],
  ['Ctrl'],
  ['Ctrl-C', 'KeyC', true],
  ['Ctrl-D', 'KeyD', true],
  ['↑', 'ArrowUp'],
  ['↓', 'ArrowDown'],
  ['←', 'ArrowLeft'],
  ['→', 'ArrowRight'],
] as const

export const defaultTouchKeys: TouchKeysBuilder = ({ slot, bind }) => {
  const doc = slot.ownerDocument
  slot.style.display = 'contents'
  for (const [label, code, control] of keys) {
    const button = doc.createElement('button')
    button.type = 'button'
    button.textContent = label
    slot.append(button)
    if (code) bind.key(button, code, { control })
    else bind.control(button)
  }
  return {
    picture() {
      const picture = doc.createElement('div')
      picture.className = 'touch-keys'
      picture.append(slot.cloneNode(true))
      picture.style.translate = `${-slot.parentElement!.scrollLeft}px`
      return picture
    },
    dispose: () => slot.replaceChildren(),
  }
}

export const defaultParts: ShellParts = {
  touchKeys: defaultTouchKeys,
  ...defaultWindowParts,
  prompts: defaultPrompts,
  topBar: defaultTopBar,
  launcher: defaultLauncher,
  emptyHint: defaultEmptyHint,
  consoleMode: defaultConsoleMode,
}
