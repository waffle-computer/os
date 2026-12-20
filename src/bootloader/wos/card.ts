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

export interface CardDoubleOptions {
  readonly title?: string
  readonly mode?: CardModeValue
  readonly meta?: Node | string
  readonly metaClass?: string
  readonly children?: readonly CardChild[] | CardChild
}

export interface CardOptions {
  readonly title?: string
  readonly mode?: CardModeValue
  readonly children?: readonly CardChild[] | CardChild
}

const CardClass = {
  DoubleRoot: 'wos-tui-card-double',
  DoubleHead: 'wos-tui-cd-head',
  DoubleLeft: 'wos-tui-cd-left',
  DoubleLeftCorner: 'wos-tui-cd-left-corner',
  DoubleRight: 'wos-tui-cd-right',
  DoubleRightCorner: 'wos-tui-cd-right-corner',
  DoubleRule: 'wos-tui-cd-rule',
  DoubleTitle: 'wos-tui-cd-title',
  DoubleMeta: 'wos-tui-cd-meta',
  DoubleBody: 'wos-tui-cd-body',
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
const ELEMENT_NODE = 1

function isElement(node: Node): node is Element {
  return node.nodeType === ELEMENT_NODE && 'classList' in node
}

function createDecorativeRule(doc: Document, className: string): HTMLDivElement {
  const rule = doc.createElement('div')
  rule.className = className
  rule.setAttribute(ARIA_HIDDEN, ARIA_TRUE)
  return rule
}

function createTitle(doc: Document, className: string, title: string): HTMLHeadingElement {
  const heading = doc.createElement('h2')
  heading.className = className
  heading.textContent = title
  return heading
}

function addClasses(element: Element, classes?: string): void {
  const trimmed = classes?.trim()
  if (!trimmed) return
  for (const token of trimmed.split(/\s+/)) {
    element.classList.add(token)
  }
}

function buildDoubleMeta(doc: Document, meta: Node | string, metaClass?: string): Element {
  if (typeof meta !== 'string' && isElement(meta)) {
    meta.classList.add(CardClass.DoubleMeta)
    addClasses(meta, metaClass)
    return meta
  }
  const span = doc.createElement('span')
  span.className = CardClass.DoubleMeta
  addClasses(span, metaClass)
  if (typeof meta === 'string') {
    span.textContent = meta
    return span
  }
  span.append(meta)
  return span
}

function hasMeta(meta?: Node | string): meta is Node | string {
  if (meta === undefined) return false
  if (typeof meta === 'string') return meta.length > 0
  return true
}

function buildHeadlessDoubleBar(doc: Document, metaEl: Element | null): readonly Node[] {
  if (metaEl === null) {
    return [
      createDecorativeRule(doc, CardClass.DoubleLeft),
      createDecorativeRule(doc, CardClass.DoubleRight),
    ]
  }
  return [
    createDecorativeRule(doc, CardClass.DoubleLeft),
    metaEl,
    createDecorativeRule(doc, CardClass.DoubleRightCorner),
  ]
}

function buildDoubleHead(
  doc: Document,
  mode: CardModeValue,
  title?: string,
  meta?: Node | string,
  metaClass?: string,
): HTMLDivElement {
  const head = doc.createElement('div')
  head.className = CardClass.DoubleHead

  const titleEl =
    title !== undefined && title.length > 0 ? createTitle(doc, CardClass.DoubleTitle, title) : null
  const metaEl = hasMeta(meta) ? buildDoubleMeta(doc, meta, metaClass) : null

  if (titleEl === null) {
    head.append(...buildHeadlessDoubleBar(doc, metaEl))
    return head
  }

  const leftClass = mode === CardMode.Left ? CardClass.DoubleLeftCorner : CardClass.DoubleLeft
  if (metaEl === null) {
    const rightClass = mode === CardMode.Right ? CardClass.DoubleRightCorner : CardClass.DoubleRight
    head.append(
      createDecorativeRule(doc, leftClass),
      titleEl,
      createDecorativeRule(doc, rightClass),
    )
    return head
  }

  head.append(
    createDecorativeRule(doc, leftClass),
    titleEl,
    createDecorativeRule(doc, CardClass.DoubleRule),
    metaEl,
    createDecorativeRule(doc, CardClass.DoubleRightCorner),
  )
  return head
}

function buildSingleHead(doc: Document, mode: CardModeValue, title?: string): HTMLDivElement {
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
    createTitle(doc, CardClass.Title, title),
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

/** Create an WOS double-bordered card frame with a split top bar and optional right-hand meta. */
export function createCardDouble(doc: Document, options: CardDoubleOptions = {}): CardElements {
  const mode = options.mode ?? CardMode.Center
  const root = doc.createElement('article')
  root.className = CardClass.DoubleRoot

  const head = buildDoubleHead(doc, mode, options.title, options.meta, options.metaClass)
  const body = doc.createElement('section')
  body.className = CardClass.DoubleBody
  appendChildren(body, options.children)

  root.append(head, body)
  return { root, body }
}

/** Create an WOS single-line 2px inset card frame with a split top bar. */
export function createCard(doc: Document, options: CardOptions = {}): CardElements {
  const mode = options.mode ?? CardMode.Center
  const root = doc.createElement('article')
  root.className = CardClass.Root

  const head = buildSingleHead(doc, mode, options.title)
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
