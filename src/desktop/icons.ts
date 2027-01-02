import { App, type AppName } from './contracts'
import terminal from './icons/terminal.svg'
import files from './icons/files.svg'
import editor from './icons/editor.svg'
import settings from './icons/settings.svg'
import guestIcon from './icons/guest.svg'

export const appIcons = {
  [App.Terminal]: terminal,
  [App.Files]: files,
  [App.Editor]: editor,
  [App.Settings]: settings,
}

export function taskIcon(app?: AppName) {
  return app ? appIcons[app] : guestIcon
}
