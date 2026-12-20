export const ButtonTheme = {
  Primary: 'primary',
  Secondary: 'secondary',
  Danger: 'danger',
} as const
export type ButtonThemeValue = (typeof ButtonTheme)[keyof typeof ButtonTheme]

const WosActionClass = {
  ActionListItem: 'wos-tui-ali',
  ActionListItemIcon: 'wos-tui-ali-icon',
  ActionListItemText: 'wos-tui-ali-text',
  ActionListItemLabel: 'wos-tui-ali-label',
  ActionListItemMeta: 'wos-tui-ali-meta',
  ActionButton: 'wos-tui-ab',
  ActionButtonStatic: 'wos-tui-ab-static',
  ActionButtonHotkey: 'wos-tui-ab-hotkey',
  ActionButtonContent: 'wos-tui-ab-content',
  ActionBar: 'wos-tui-action-bar',
  Button: 'wos-tui-btn',
  ButtonPrimary: 'wos-tui-btn-primary',
  ButtonSecondary: 'wos-tui-btn-secondary',
  ButtonDanger: 'wos-tui-btn-danger',
  ButtonGroup: 'wos-tui-btn-group',
  ButtonGroupFull: 'wos-tui-btn-group-full',
} as const

const WosDataset = {
  Selected: 'selected',
} as const

const SELECTED_TRUE = 'true'

const BUTTON_THEME_CLASS: Readonly<Record<ButtonThemeValue, string>> = {
  [ButtonTheme.Primary]: WosActionClass.ButtonPrimary,
  [ButtonTheme.Secondary]: WosActionClass.ButtonSecondary,
  [ButtonTheme.Danger]: WosActionClass.ButtonDanger,
}

export interface ActionListItemOptions {
  readonly icon: string
  readonly label: string
  readonly meta?: string
  readonly selected?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

export interface ActionListItemElements {
  readonly button: HTMLButtonElement
  readonly iconEl: HTMLSpanElement
  readonly labelEl: HTMLSpanElement
  readonly metaEl: HTMLSpanElement
}

export interface ActionButtonOptions {
  readonly hotkey?: string
  readonly label: string
  readonly interactive?: boolean
  readonly selected?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

export interface ButtonOptions {
  readonly label: string
  readonly theme?: ButtonThemeValue
  readonly disabled?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

function createSpan(doc: Document, className: string, text: string): HTMLSpanElement {
  const span = doc.createElement('span')
  span.className = className
  span.textContent = text
  return span
}

/** Create an WOS two-cell ActionListItem backed by a native button. */
export function createActionListItem(
  doc: Document,
  options: ActionListItemOptions,
): ActionListItemElements {
  const button = doc.createElement('button')
  button.type = 'button'
  button.className = WosActionClass.ActionListItem

  const iconEl = createSpan(doc, WosActionClass.ActionListItemIcon, options.icon)
  iconEl.setAttribute('aria-hidden', 'true')

  const textEl = doc.createElement('span')
  textEl.className = WosActionClass.ActionListItemText

  const labelEl = createSpan(doc, WosActionClass.ActionListItemLabel, options.label)
  const metaEl = createSpan(doc, WosActionClass.ActionListItemMeta, options.meta ?? '')

  textEl.append(labelEl, metaEl)
  button.append(iconEl, textEl)

  if (options.selected) {
    button.dataset[WosDataset.Selected] = SELECTED_TRUE
  }
  if (options.onClick) {
    button.addEventListener('click', options.onClick)
  }

  return { button, iconEl, labelEl, metaEl }
}

/** Create an WOS ActionButton (interactive `<button>` or static `<span>` legend hint). */
export function createActionButton(doc: Document, options: ActionButtonOptions): HTMLElement {
  const interactive = options.interactive !== false
  const root = createActionButtonRoot(doc, interactive, options.onClick)

  if (options.selected) {
    root.dataset[WosDataset.Selected] = SELECTED_TRUE
  }
  if (options.hotkey !== undefined && options.hotkey.length > 0) {
    root.append(createSpan(doc, WosActionClass.ActionButtonHotkey, options.hotkey))
  }
  root.append(createSpan(doc, WosActionClass.ActionButtonContent, options.label))

  return root
}

function createActionButtonRoot(
  doc: Document,
  interactive: boolean,
  onClick?: (event: MouseEvent) => void,
): HTMLElement {
  if (!interactive) {
    const span = doc.createElement('span')
    span.className = `${WosActionClass.ActionButton} ${WosActionClass.ActionButtonStatic}`
    return span
  }
  const button = doc.createElement('button')
  button.type = 'button'
  button.className = WosActionClass.ActionButton
  if (onClick) {
    button.addEventListener('click', onClick)
  }
  return button
}

/** Create an WOS ActionBar container holding ActionButton or custom nodes. */
export function createActionBar(doc: Document, items: readonly Node[]): HTMLElement {
  const bar = doc.createElement('div')
  bar.className = WosActionClass.ActionBar
  for (const item of items) {
    bar.append(item)
  }
  return bar
}

/** Create an WOS Button with primary, secondary, or danger styling. */
export function createButton(doc: Document, options: ButtonOptions): HTMLButtonElement {
  const button = doc.createElement('button')
  button.type = 'button'
  const themeClass = BUTTON_THEME_CLASS[options.theme ?? ButtonTheme.Primary]
  button.className = `${WosActionClass.Button} ${themeClass}`
  button.textContent = options.label

  if (options.disabled) {
    button.disabled = true
  }
  if (options.onClick) {
    button.addEventListener('click', options.onClick)
  }

  return button
}

/** Create an WOS ButtonGroup wrapping one or more buttons. */
export function createButtonGroup(
  doc: Document,
  buttons: readonly HTMLButtonElement[],
  full?: boolean,
): HTMLElement {
  const group = doc.createElement('div')
  group.className = full
    ? `${WosActionClass.ButtonGroup} ${WosActionClass.ButtonGroupFull}`
    : WosActionClass.ButtonGroup
  for (const button of buttons) {
    group.append(button)
  }
  return group
}
