import { BootView, formatFirmwareMeta, type BootViewValue, type FirmwareInfo } from './contract'
import { createBadge } from './wos'

const FIRMWARE_TITLE = 'WAFFLE OS FIRMWARE'
const TITLES: Readonly<Record<BootViewValue, string>> = {
  [BootView.Root]: FIRMWARE_TITLE,
  [BootView.Diagnostics]: `${FIRMWARE_TITLE} // DIAGNOSTICS`,
  [BootView.Reset]: `${FIRMWARE_TITLE} // RESET WORKSPACE`,
}

/** The menu scrolls its status with the targets. Subviews keep feedback above the footer. */
export function createBootFrame(
  doc: Document,
  firmware: FirmwareInfo,
  view: BootViewValue,
  ...content: readonly Node[]
) {
  const meta = formatFirmwareMeta(firmware)
  const topBar = doc.createElement('div')
  topBar.className = 'boot-topbar'
  const title = doc.createElement('span')
  title.className = 'boot-title'
  title.textContent = TITLES[view]
  const badge = createBadge(doc, meta)
  badge.classList.add('boot-meta-desktop')
  topBar.append(title, badge)

  const mobileMeta = doc.createElement('div')
  mobileMeta.className = 'boot-meta-mobile'
  mobileMeta.append(createBadge(doc, meta))

  const inner = doc.createElement('div')
  inner.className = 'boot-main-inner'
  inner.append(mobileMeta, ...content)
  const main = doc.createElement('div')
  main.className = 'boot-main'
  main.append(inner)

  const frame = doc.createElement('div')
  frame.className = 'boot-frame'
  frame.append(topBar, main)

  const status = doc.createElement('div')
  status.className = 'boot-status'
  status.setAttribute('aria-live', 'polite')
  if (view === BootView.Root) inner.append(status)
  else {
    status.classList.add('boot-status-pinned')
    frame.append(status)
  }

  const bottomBar = doc.createElement('div')
  bottomBar.className = 'boot-bottombar'
  frame.append(bottomBar)
  return { frame, status, bottomBar }
}
