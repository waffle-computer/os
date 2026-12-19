import { openWindows, showTabs } from './tabs'

const tabs = new AbortController()
openWindows()
showTabs(tabs.signal)
window.addEventListener('pagehide', () => tabs.abort(), { once: true })
