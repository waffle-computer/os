import { describe } from './session/storage'

async function start() {
  const panic = document.querySelector<HTMLPreElement>('#panic')!
  try {
    const ui = await import('./ui/desktop')
    await ui.desktop()
  } catch (error) {
    panic.textContent = `Kernel panic: could not open tty1\n${describe(error)}\n\nPress Enter to retry.`
    panic.hidden = false
    const retry = (event: KeyboardEvent) => {
      if (event.key !== 'Enter') return
      window.removeEventListener('keydown', retry)
      panic.hidden = true
      void start()
    }
    window.addEventListener('keydown', retry)
  }
}
void start()
