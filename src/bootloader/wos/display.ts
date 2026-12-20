export const BadgeTone = {
  Neutral: 'neutral',
  Accent: 'accent',
  Ok: 'ok',
  Warn: 'warn',
  Error: 'error',
  Info: 'info',
} as const
export type BadgeToneValue = (typeof BadgeTone)[keyof typeof BadgeTone]

export const AlertTone = {
  Neutral: 'neutral',
  Ok: 'ok',
  Warn: 'warn',
  Error: 'error',
} as const
export type AlertToneValue = (typeof AlertTone)[keyof typeof AlertTone]

export type TableCellContent = Node | string

const DisplayClass = {
  Badge: 'wos-tui-badge',
  BadgeNeutral: 'wos-tui-badge-neutral',
  BadgeAccent: 'wos-tui-badge-accent',
  BadgeOk: 'wos-tui-badge-ok',
  BadgeWarn: 'wos-tui-badge-warn',
  BadgeError: 'wos-tui-badge-error',
  BadgeInfo: 'wos-tui-badge-info',
  Alert: 'wos-tui-alert',
  AlertOk: 'wos-tui-alert-ok',
  AlertWarn: 'wos-tui-alert-warn',
  AlertError: 'wos-tui-alert-error',
  Table: 'wos-tui-table',
  TableBody: 'wos-tui-tbody',
  TableRow: 'wos-tui-tr',
  TableCell: 'wos-tui-td',
  Loader: 'wos-tui-loader',
} as const

const BADGE_TONE_CLASS: Readonly<Record<BadgeToneValue, string>> = {
  [BadgeTone.Neutral]: DisplayClass.BadgeNeutral,
  [BadgeTone.Accent]: DisplayClass.BadgeAccent,
  [BadgeTone.Ok]: DisplayClass.BadgeOk,
  [BadgeTone.Warn]: DisplayClass.BadgeWarn,
  [BadgeTone.Error]: DisplayClass.BadgeError,
  [BadgeTone.Info]: DisplayClass.BadgeInfo,
}

const ALERT_TONE_CLASS: Readonly<Record<AlertToneValue, string | null>> = {
  [AlertTone.Neutral]: null,
  [AlertTone.Ok]: DisplayClass.AlertOk,
  [AlertTone.Warn]: DisplayClass.AlertWarn,
  [AlertTone.Error]: DisplayClass.AlertError,
}

const BLOCK_LOADER_FRAMES = ['▖', '▘', '▝', '▗'] as const
const BLOCK_LOADER_STATIC = '■'
const BLOCK_LOADER_INTERVAL_MS = 100
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const ARIA_HIDDEN_ATTR = 'aria-hidden'
const ARIA_TRUE = 'true'
const ABORT_EVENT = 'abort'

function prefersReducedMotion(doc: Document): boolean {
  const view = doc.defaultView
  if (!view || typeof view.matchMedia !== 'function') return false
  return view.matchMedia(REDUCED_MOTION_QUERY).matches
}

/** Create an WOS monospace badge pill with an optional semantic fill tone. */
export function createBadge(
  doc: Document,
  text: string,
  tone: BadgeToneValue = BadgeTone.Neutral,
): HTMLSpanElement {
  const badge = doc.createElement('span')
  badge.className = `${DisplayClass.Badge} ${BADGE_TONE_CLASS[tone]}`
  badge.textContent = text
  return badge
}

/** Create an WOS alert banner with offset block shadow and optional status bar. */
export function createAlertBanner(
  doc: Document,
  text: string,
  tone: AlertToneValue = AlertTone.Neutral,
): HTMLElement {
  const banner = doc.createElement('div')
  const modifier = ALERT_TONE_CLASS[tone]
  banner.className = modifier ? `${DisplayClass.Alert} ${modifier}` : DisplayClass.Alert
  banner.textContent = text
  return banner
}

/** Create a single WOS table column cell (`<td>`) accepting text or a DOM node. */
export function createTableColumn(doc: Document, content: TableCellContent): HTMLTableCellElement {
  const cell = doc.createElement('td')
  cell.className = DisplayClass.TableCell
  if (typeof content === 'string') {
    cell.textContent = content
    return cell
  }
  cell.append(content)
  return cell
}

/** Create an WOS table row (`<tr>`) composed of `createTableColumn` cells. */
export function createTableRow(
  doc: Document,
  cells: readonly TableCellContent[],
): HTMLTableRowElement {
  const row = doc.createElement('tr')
  row.className = DisplayClass.TableRow
  for (const content of cells) {
    row.append(createTableColumn(doc, content))
  }
  return row
}

/** Create an WOS monospace table (`<table><tbody>...</tbody></table>`). */
export function createTable(
  doc: Document,
  rows: readonly (readonly TableCellContent[])[],
): HTMLTableElement {
  const table = doc.createElement('table')
  table.className = DisplayClass.Table
  const tbody = doc.createElement('tbody')
  tbody.className = DisplayClass.TableBody
  for (const cells of rows) {
    tbody.append(createTableRow(doc, cells))
  }
  table.append(tbody)
  return table
}

/** Create an WOS quadrant block loader stepped until `signal` aborts, or static under reduced motion. */
export function createBlockLoader(doc: Document, signal: AbortSignal): HTMLSpanElement {
  const loader = doc.createElement('span')
  loader.className = DisplayClass.Loader
  loader.setAttribute(ARIA_HIDDEN_ATTR, ARIA_TRUE)

  if (prefersReducedMotion(doc)) {
    loader.textContent = BLOCK_LOADER_STATIC
    return loader
  }

  let frame = 0
  loader.textContent = BLOCK_LOADER_FRAMES[0]
  if (signal.aborted) return loader

  const stop = (): void => {
    globalThis.clearInterval(timer)
  }

  const timer = globalThis.setInterval(() => {
    if (signal.aborted) {
      stop()
      return
    }
    frame = (frame + 1) % BLOCK_LOADER_FRAMES.length
    loader.textContent = BLOCK_LOADER_FRAMES[frame] ?? BLOCK_LOADER_STATIC
  }, BLOCK_LOADER_INTERVAL_MS)

  signal.addEventListener(ABORT_EVENT, stop, { once: true })
  return loader
}
