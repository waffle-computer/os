/** Group related firmware lines under a plain text heading. */
export function createSection(doc: Document, title: string, content: Node): HTMLElement {
  const section = doc.createElement('section')
  const heading = doc.createElement('h2')
  heading.className = 'wos-tui-card-title'
  heading.textContent = title
  const body = doc.createElement('div')
  body.className = 'wos-tui-card-body'
  body.append(content)
  section.append(heading, body)
  return section
}
