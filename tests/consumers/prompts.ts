import { mountPrompts, type PromptBuilder, type PromptPresentation } from '../../src/ui'
import { defaultPrompts } from '../../src/ui/shared-defaults'

const alternate: PromptBuilder = ({ parent, before }) => {
  const doc = parent.ownerDocument
  const root = doc.createElement('section')
  root.setAttribute('role', 'alertdialog')
  const heading = doc.createElement('strong')
  const detail = doc.createElement('span')
  const note = doc.createElement('input')
  note.setAttribute('aria-label', 'Private note')
  const choices = doc.createElement('nav')
  root.append(heading, detail, note, choices)
  parent.insertBefore(root, before ?? null)
  return {
    root,
    update(prompt) {
      root.hidden = !prompt
      choices.replaceChildren()
      if (!prompt) return
      root.setAttribute('aria-label', prompt.title)
      heading.textContent = prompt.title
      detail.textContent = prompt.detail ?? ''
      for (const action of prompt.actions) {
        const button = doc.createElement('button')
        const label = doc.createElement('span')
        label.textContent = action.label
        button.append(label)
        if (action.danger) button.style.color = 'firebrick'
        button.addEventListener('click', action.onClick)
        choices.append(button)
      }
    },
    dispose: () => root.remove(),
  }
}

export const customPrompts: PromptPresentation = (context, signal) => {
  mountPrompts(context.bar, context, alternate, signal)
  context.status.subscribe(({ text }) => {
    context.statusElement.textContent = 'Custom · ' + text
  }, signal)
}

export const prompts: PromptPresentation = (context, signal) => {
  const doc = context.parent.ownerDocument
  const controls = doc.createElement('aside')
  Object.assign(controls.style, { position: 'fixed', bottom: '0', right: '0', zIndex: '9999' })
  let active: AbortController | undefined
  function select(present?: PromptPresentation) {
    active?.abort()
    context.statusElement.textContent = ''
    if (!present) return
    active = new AbortController()
    present(context, active.signal)
  }
  function add(name: string, present?: PromptPresentation) {
    const button = doc.createElement('button')
    button.textContent = name
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', () => select(present))
    controls.append(button)
  }
  add('Stock prompts', defaultPrompts)
  add('Custom prompts', customPrompts)
  add('Detach prompts')
  doc.body.append(controls)
  select(defaultPrompts)
  signal.addEventListener(
    'abort',
    () => {
      active?.abort()
      controls.remove()
    },
    { once: true },
  )
}
