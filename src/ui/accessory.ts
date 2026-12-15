import type { View } from '../terminal/terminal'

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

export function accessory(view: () => View | undefined) {
  const row = document.querySelector('#keys')!
  const ctrl = document.createElement('button')
  ctrl.ariaPressed = 'false'
  for (const [label, code, control] of keys) {
    const button = code ? document.createElement('button') : ctrl
    button.textContent = label
    button.onpointerdown = (event) => event.preventDefault()
    button.onmousedown = (event) => event.preventDefault()
    button.onclick = () => {
      const terminal = view()
      if (!terminal) return
      terminal.focus()
      if (code) terminal.keys.press(code, control)
      else terminal.keys.toggleControl()
    }
    row.append(button)
  }
  return (armed: boolean) => {
    ctrl.ariaPressed = String(armed)
  }
}
