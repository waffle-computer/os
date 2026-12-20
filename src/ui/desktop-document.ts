import { Uncertainty, ViewportPlacement, type Placement } from './viewport-placement'
export { PlacementKind, Uncertainty, type Axis, type Placement } from './viewport-placement'

export type Viewport = Readonly<{
  lifetime: AbortSignal
  revision: number
  layoutWidth: number
  layoutHeight: number
  backingDpr: number
  visual: Readonly<{ left: number; top: number; width: number; height: number; scale: number }>
  placement: Placement
}>

export interface DesktopDocument {
  readonly document: Document
  readonly stage: HTMLElement
  readonly lifetime: AbortSignal
  read(): Viewport | undefined
  subscribe(notify: (next: Viewport) => void, signal: AbortSignal): void
}

export interface SecondaryDesktopDocument extends DesktopDocument {
  readonly controls: HTMLElement
}

const POLL_MS = 200
const OBSERVATION_GAP_MS = 1500
const SETUP_LIMIT_MS = 15_000
const TERMINAL_FONT = '16px "JetBrains Mono Variable"'

function current(win: Window, doc: Document, parent: Document) {
  try {
    if (win.closed || win.document !== doc || doc.defaultView !== win) return false
    if (doc === parent) return true
    const opener = parent.defaultView
    return opener !== null && win.opener === opener && opener.document === parent && !opener.closed
  } catch {
    return false
  }
}

function geometry(win: Window) {
  const v = win.visualViewport
  const visual = {
    left: v?.offsetLeft ?? 0,
    top: v?.offsetTop ?? 0,
    width: v?.width ?? win.innerWidth,
    height: v?.height ?? win.innerHeight,
    scale: v?.scale ?? 1,
  }
  const display = win.screen
  const signature = [
    win.screenX,
    win.screenY,
    win.outerWidth,
    win.outerHeight,
    win.innerWidth,
    win.innerHeight,
    win.devicePixelRatio,
    display.width,
    display.height,
    display.availWidth,
    display.availHeight,
    visual.left,
    visual.top,
    visual.width,
    visual.height,
    visual.scale,
  ]
  return {
    signature,
    visual,
    layoutWidth: win.innerWidth,
    layoutHeight: win.innerHeight,
    backingDpr: win.devicePixelRatio,
  }
}

function observe(stage: HTMLElement, parent: Document, signal: AbortSignal) {
  const doc = stage.ownerDocument
  if (!doc.defaultView) throw new Error('This document has no desktop window.')
  const win = doc.defaultView
  const owner = new AbortController()
  const lifetime = owner.signal
  const placement = new ViewportPlacement()
  const listeners = new Set<(next: Viewport) => void>()
  let previous: number[] = []
  let hidden = doc.hidden
  let last = performance.now()
  let revision = 0
  let snapshot: Viewport | undefined

  function retire() {
    owner.abort()
  }
  function dispose() {
    if (lifetime.aborted) return
    retire()
    if (doc !== parent && current(win, doc, parent)) win.close()
  }
  function live() {
    if (lifetime.aborted) return false
    if (current(win, doc, parent) && stage.isConnected && stage.ownerDocument === doc) return true
    dispose()
    return false
  }
  function read(pointer?: PointerEvent): Viewport | undefined {
    if (!live()) return
    const now = performance.now()
    const { signature, ...size } = geometry(win)
    const changed = signature.some((v, i) => !Object.is(v, previous[i]))
    const gap = now - last > OBSERVATION_GAP_MS
    last = now
    const { width, height, scale } = size.visual
    if (doc.hidden) placement.invalidate(Uncertainty.Hidden)
    else if (
      !signature.every(Number.isFinite) ||
      width <= 0 ||
      height <= 0 ||
      scale <= 0 ||
      size.backingDpr <= 0
    )
      placement.invalidate(Uncertainty.Inconsistent)
    else {
      if (snapshot && (changed || gap || hidden)) placement.invalidate(Uncertainty.Changed)
      if (pointer) placement.observe(pointer, width, height, now)
    }
    hidden = doc.hidden
    if (!changed && !gap && snapshot?.placement === placement.value) return snapshot
    previous = signature
    const next = { ...size, placement: placement.value, revision: ++revision, lifetime }
    snapshot = next
    for (const notify of Array.from(listeners)) {
      if (lifetime.aborted || snapshot !== next) break
      notify(next)
      if (!live()) return
    }
    return lifetime.aborted ? undefined : snapshot
  }
  function move(event: PointerEvent) {
    if (
      !event.isTrusted ||
      !event.isPrimary ||
      event.pointerType !== 'mouse' ||
      event.buttons !== 0
    )
      return
    if (event.target instanceof win.Element && event.target.hasPointerCapture(event.pointerId))
      return
    if (
      event.clientX < 0 ||
      event.clientX >= win.innerWidth ||
      event.clientY < 0 ||
      event.clientY >= win.innerHeight
    )
      return
    read(event)
  }
  function subscribe(listener: (next: Viewport) => void, stop: AbortSignal) {
    if (stop.aborted || lifetime.aborted) return
    const value = read()
    if (!value || stop.aborted) return
    const notify = (next: Viewport) => {
      if (!stop.aborted) listener(next)
    }
    listeners.add(notify)
    stop.addEventListener('abort', () => listeners.delete(notify), { once: true, signal: lifetime })
    notify(value)
    live()
  }
  const refresh = () => {
    read()
  }
  const options = { signal: lifetime }
  const poll = setInterval(refresh, POLL_MS)
  lifetime.addEventListener(
    'abort',
    () => {
      clearInterval(poll)
      listeners.clear()
    },
    { once: true },
  )
  signal.addEventListener('abort', dispose, { ...options, once: true })
  if (doc !== parent) parent.defaultView?.addEventListener('pagehide', dispose, options)
  win.addEventListener('pagehide', retire, options)
  for (const event of ['resize', 'focus', 'blur']) win.addEventListener(event, refresh, options)
  win.visualViewport?.addEventListener('resize', refresh, options)
  win.visualViewport?.addEventListener('scroll', refresh, options)
  doc.addEventListener('visibilitychange', refresh, options)
  doc.addEventListener('pointermove', move, { ...options, capture: true })
  if (signal.aborted) dispose()
  return { document: doc, stage, lifetime, read: () => read(), subscribe, dispose }
}

/** Bind the main stage for the lifetime of the multi-window presentation only. */
export function observeDesktop(stage: HTMLElement, signal: AbortSignal): DesktopDocument {
  return observe(stage, stage.ownerDocument, signal)
}

function stylesheet(doc: Document, source: HTMLLinkElement) {
  const link = doc.createElement('link')
  link.integrity = source.integrity
  link.referrerPolicy = source.referrerPolicy
  link.nonce = source.nonce
  link.rel = 'stylesheet'
  link.href = source.href
  link.media = source.media
  if (source.crossOrigin !== null) link.crossOrigin = source.crossOrigin
  return new Promise<void>((resolve, reject) => {
    link.onload = () => resolve()
    link.onerror = () => reject(new Error('Could not load the desktop stylesheet.'))
    doc.head.append(link)
  })
}

async function styles(parent: Document, desktop: DesktopDocument) {
  const doc = desktop.document
  const check = () => {
    if (!desktop.read()) throw new Error('The other desktop closed during setup.')
  }
  const loads: Promise<void>[] = []
  for (const source of parent.querySelectorAll('style,link[rel~="stylesheet"]')) {
    if (source instanceof parent.defaultView!.HTMLLinkElement) {
      if (!source.disabled) loads.push(stylesheet(doc, source))
      continue
    }
    doc.head.append(doc.importNode(source, true))
  }
  await Promise.all(loads)
  check()
  await doc.fonts.load(TERMINAL_FONT)
  check()
  await doc.fonts.ready
}

/** Open within user activation. Never navigate or close a document that replaced the popup. */
export async function openDesktopDocument(
  parent: Document,
  signal: AbortSignal,
): Promise<SecondaryDesktopDocument> {
  signal.throwIfAborted()
  const source = parent.defaultView
  if (!source || source.document !== parent) throw new Error('The desktop is no longer open.')
  const win = source.open('', '_blank', 'popup')
  if (!win) throw new Error('Allow popups to open another desktop.')
  const doc = win.document
  if (!current(win, doc, parent)) throw new Error('Unable to access the other desktop.')
  const main = doc.createElement('main')
  const controls = doc.createElement('div')
  const stage = doc.createElement('div')
  const desktop = observe(stage, parent, signal)
  const { lifetime } = desktop
  const timeout = setTimeout(desktop.dispose, SETUP_LIMIT_MS)
  try {
    lifetime.throwIfAborted()
    doc.title = parent.title
    doc.documentElement.lang = parent.documentElement.lang
    controls.style.flex = 'none'
    stage.id = 'desktop-stage'
    main.append(controls, stage)
    doc.body.append(main)
    const lost = new Promise<never>((_, reject) => {
      lifetime.addEventListener('abort', () => reject(lifetime.reason), { once: true })
    })
    await Promise.race([styles(parent, desktop), lost])
    if (!desktop.read()) throw new Error('The other desktop closed during setup.')
    return {
      document: doc,
      stage,
      lifetime,
      read: desktop.read,
      subscribe: desktop.subscribe,
      controls,
    }
  } catch (error) {
    desktop.dispose()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
