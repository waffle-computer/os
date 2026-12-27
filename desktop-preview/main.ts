import '@fontsource-variable/geist/index.css'
import '@fontsource-variable/jetbrains-mono/index.css'
import { ShellWm } from '../src/ui'
import { ShellMode } from '../src/wm'
import { mountDesktop, type DesktopServices } from '../src/desktop'
import { Settings } from '../src/desktop/preferences'
import { createPreviewFiles } from './files'
import { previewTerminals, Editor } from './fixtures'
import './fixtures.css'

const host: DesktopServices['attach'] = (stage, events, lifetime, titleHeight) =>
  new ShellWm(
    stage,
    ShellMode.Desktop,
    {
      configure() {},
      focusChanged: events.focus,
      focusRefreshed: events.focus,
      layerDismissed: (layer) => events.dismissed(layer.id),
      closeRequested: events.close,
      toggleOverview: events.overview,
      newTerminal: events.newTerminal,
      keyboard: () => null,
      canTransfer: () => false,
      layoutApplied() {},
      outputDrop() {},
      windowHeld() {},
    },
    lifetime,
    titleHeight,
  )

const root = document.querySelector<HTMLElement>('#desktop')!
async function preview() {
  const filesystem = await createPreviewFiles()
  const settings = new Settings()
  try {
    const dispose = mountDesktop(root, {
      files: filesystem.files,
      settings,
      ...previewTerminals(),
      Editor,
      attach: host,
    })
    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return
      dispose()
      settings.dispose()
      void filesystem.dispose()
    })
  } catch (error) {
    settings.dispose()
    await filesystem.dispose()
    throw error
  }
}
void preview().catch((error: unknown) => {
  root.textContent = error instanceof Error ? error.message : 'The desktop could not start.'
  console.error(error)
})
