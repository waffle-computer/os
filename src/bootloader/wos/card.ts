export const CardMode = {
  Center: 'center',
  Left: 'left',
  Right: 'right',
} as const
export type CardModeValue = (typeof CardMode)[keyof typeof CardMode]

export type CardChild = Node | string

export interface CardElements {
  readonly root: HTMLElement
  readonly body: HTMLElement
}

export interface CardOptions {
  readonly title?: string
  readonly mode?: CardModeValue
  readonly children?: readonly CardChild[] | CardChild
}

const CardClass = {
  Root: 'wos-tui-card',
  Head: 'wos-tui-card-head',
  Left: 'wos-tui-card-left',
  LeftCorner: 'wos-tui-card-left-corner',
  Right: 'wos-tui-card-right',
  RightCorner: 'wos-tui-card-right-corner',
  Title: 'wos-tui-card-title',
  Body: 'wos-tui-card-body',
  Divider: 'wos-tui-divider',
  DividerSubtle: 'wos-tui-divider--subtle',
  DividerLine: 'wos-tui-divider-line',
  RowBetween: 'wos-tui-row-between',
} as const

const ARIA_HIDDEN = 'aria-hidden'
const ARIA_TRUE = 'true'
const ROLE_ATTR = 'role'
const ROLE_SEPARATOR = 'separator'

function createDecorativeRule(doc: Document, className: string): HTMLDivElement {
  const rule = doc.createElement('div')
  rule.className = className
  rule.setAttribute(ARIA_HIDDEN, ARIA_TRUE)
  return rule
}

function createTitle(doc: Document, title: string): HTMLHeadingElement {
  const heading = doc.createElement('h2')
  heading.className = CardClass.Title
  heading.textContent = title
  return heading
}

function buildHead(doc: Document, mode: CardModeValue, title?: string): HTMLDivElement {
  const head = doc.createElement('div')
  head.className = CardClass.Head

  if (title === undefined || title.length === 0) {
    head.append(
      createDecorativeRule(doc, CardClass.Left),
      createDecorativeRule(doc, CardClass.Right),
    )
    return head
  }

  const leftClass = mode === CardMode.Left ? CardClass.LeftCorner : CardClass.Left
  const rightClass = mode === CardMode.Right ? CardClass.RightCorner : CardClass.Right
  head.append(
    createDecorativeRule(doc, leftClass),
    createTitle(doc, title),
    createDecorativeRule(doc, rightClass),
  )
  return head
}

function isChildList(value: readonly CardChild[] | CardChild): value is readonly CardChild[] {
  return Array.isArray(value)
}

function appendChildren(body: HTMLElement, children?: readonly CardChild[] | CardChild): void {
  if (children === undefined) return
  if (typeof children === 'string') {
    body.append(children)
    return
  }
  if (isChildList(children)) {
    for (const child of children) {
      body.append(child)
    }
    return
  }
  body.append(children)
}

function toRowChild(doc: Document, content: Node | string): Node {
  if (typeof content !== 'string') return content
  const span = doc.createElement('span')
  span.textContent = content
  return span
}

/** Create an WOS single-line 2px inset card frame with a split top bar. */
export function createCard(doc: Document, options: CardOptions = {}): CardElements {
  const mode = options.mode ?? CardMode.Center
  const root = doc.createElement('article')
  root.className = CardClass.Root

  const head = buildHead(doc, mode, options.title)
  const body = doc.createElement('section')
  body.className = CardClass.Body
  appendChildren(body, options.children)

  root.append(head, body)
  return { root, body }
}

/** Create an WOS horizontal divider bar centered inside one text row. */
export function createDivider(doc: Document, subtle = false): HTMLElement {
  const divider = doc.createElement('div')
  divider.className = subtle ? `${CardClass.Divider} ${CardClass.DividerSubtle}` : CardClass.Divider
  divider.setAttribute(ROLE_ATTR, ROLE_SEPARATOR)

  const line = doc.createElement('div')
  line.className = CardClass.DividerLine
  line.setAttribute(ARIA_HIDDEN, ARIA_TRUE)

  divider.append(line)
  return divider
}

/** Create an WOS space-between flex row with left and right content. */
export function createRowSpaceBetween(
  doc: Document,
  left: Node | string,
  right: Node | string,
): HTMLElement {
  const row = doc.createElement('div')
  row.className = CardClass.RowBetween
  row.append(toRowChild(doc, left), toRowChild(doc, right))
  return row
}
