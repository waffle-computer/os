export function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export function buildFrameHeader(doc: Document, titleText: string, metaText?: string): HTMLElement {
  const head = element(doc, 'div', 'boot-head')
  const cornerLeft = element(doc, 'span', 'boot-corner-l')
  cornerLeft.setAttribute('aria-hidden', 'true')
  const title = element(doc, 'span', 'boot-title', titleText)
  const rule = element(doc, 'span', 'boot-rule')
  rule.setAttribute('aria-hidden', 'true')
  const cornerRight = element(doc, 'span', 'boot-corner-r')
  cornerRight.setAttribute('aria-hidden', 'true')
  if (metaText !== undefined) {
    head.append(cornerLeft, title, rule, element(doc, 'span', 'boot-meta', metaText), cornerRight)
    return head
  }
  head.append(cornerLeft, title, rule, cornerRight)
  return head
}

export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}
