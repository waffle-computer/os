import { createBrowserDispatcher } from '@shaulavo/hotkeys'
import { describe } from './session/storage'

const RETRY_COMMAND = 'panic.retry'

/**
 * No shell (and so no keyboard router) is running: the page's only key is `Enter`, which
 * retries once.
 */
function retryOnEnter(retry: () => void): void {
  const keys = createBrowserDispatcher({
    root: document,
    keymap: [{ keys: 'Enter', command: RETRY_COMMAND }],
  })
  const page = keys.createNode({
    commands: {
      [RETRY_COMMAND]: () => {
        keys.dispose()
        retry()
        return true
      },
    },
  })
  keys.attachElement(page, document.documentElement)
}

async function start() {
  const panic = document.querySelector<HTMLPreElement>('#panic')!
  try {
    const ui = await import('./ui/desktop')
    await ui.desktop()
  } catch (error) {
    panic.textContent = `Kernel panic: could not open tty1\n${describe(error)}\n\nPress Enter to retry.`
    panic.hidden = false
    retryOnEnter(() => {
      panic.hidden = true
      void start()
    })
  }
}
void start()
