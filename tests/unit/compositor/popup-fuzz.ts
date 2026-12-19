import { expect } from 'bun:test'
import {
  XdgPopupEvent,
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerRequest,
  XdgSurfaceEvent,
  type PopupPlacement,
} from '../../../src/compositor/index'
import { LayoutMode, MAIN_OUTPUT, WindowStateKey, WmCommandKind } from '../../../src/wm'
import type { FakeElement } from '../wm/fake-dom'
import type { Desktop } from './desktop'
import { GpuPainter } from './gpu-painter'
import type { PagePoint } from './host-harness'
import type { Page } from './page-harness'
import { MAY_SLIDE, PAGE, REACTIVE } from './popup-client'
import { createRandom, type Random } from './seeded-random'
import type { ModelRect } from './wayland-model'
import {
  ackSerial,
  CLIENT,
  commit,
  createPositioner,
  createSurface,
  destroyPopup,
  destroySurface,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  getPopup,
  getToplevel,
  getXdgSurface,
  Id,
  positioner,
  repositionPopup,
  WIDE,
} from './worker-client'

const FIRST_NEW_ID = 1000
const TURNS = 60
const MAX_WINDOWS = 4
const MAX_POPUPS = 5
const LAYOUTS = Object.values(LayoutMode)
const FILLED_STATES = [WindowStateKey.Maximized, WindowStateKey.Fullscreen]
const { SlideX, SlideY, FlipX, FlipY, ResizeX, ResizeY } = XdgPositionerConstraintAdjustment
/** What a client may allow on top of sliding, which alone can always keep a popup on the page. */
const MORE_ADJUSTMENTS = [0, FlipX, FlipY, FlipX | FlipY, ResizeX | ResizeY]

interface Drawn {
  readonly surface: number
  readonly xdg: number
  readonly role: number
  /** The last configure that the client has answered. */
  answered: number
}

interface FuzzWindow extends Drawn {
  readonly painter: GpuPainter | null
  /** It has to draw again to be sure that the page has a frame of it. */
  needsFrame: boolean
}

/** Where the page last told the client that its popup goes. */
interface Told {
  readonly geometry: ModelRect
  /** Where what it opened from was on its way to by then, if it was open at all. */
  readonly parentAt: PagePoint | null
}

interface FuzzPopup extends Drawn {
  readonly parent: FuzzWindow | FuzzPopup
  isKeptOnPage: boolean
  isReactive: boolean
  readonly tokens: number[]
  told: Told | null
}

type Act = () => void | Promise<void>

const isPopup = (drawn: FuzzWindow | FuzzPopup): drawn is FuzzPopup => 'parent' in drawn

function windowOf(drawn: FuzzWindow | FuzzPopup): FuzzWindow {
  return isPopup(drawn) ? windowOf(drawn.parent) : drawn
}

function isOnPage({ x, y, width, height }: ModelRect): boolean {
  return x >= 0 && y >= 0 && x + width <= PAGE.width && y + height <= PAGE.height
}

const round = ({ x, y }: PagePoint): PagePoint => ({ x: Math.round(x), y: Math.round(y) })
const isSamePoint = (a: PagePoint | null, b: PagePoint) => a?.x === b.x && a.y === b.y

/**
 * A client opens windows, menus and submenus in any order. It asks for a popup's place before the
 * window has a frame, with one on its way, or after. Meanwhile the windows slide and scroll, stop
 * halfway, change their layout, lose frames and close, and the user drags them and switches to
 * another tab and back.
 *
 * Every popup must hear where it goes once the page is done with the frames or hidden, whatever
 * still moves. When nothing does any more, each is next to what it opened from, and on the page.
 */
export class PopupFuzz {
  readonly #page: Page
  readonly #desktop: Desktop
  readonly #random: Random
  readonly #windows: FuzzWindow[] = []
  /** In the order that they opened in: only the last may close. */
  readonly #popups: FuzzPopup[] = []
  #nextId = FIRST_NEW_ID

  constructor(page: Page, seed: number) {
    this.#page = page
    this.#desktop = page.host.desktop!
    this.#random = createRandom(seed)
    page.onPlaced = (placement) => this.#onPlaced(placement)
  }

  async run(): Promise<void> {
    await this.#openWindow()
    for (let turn = 0; turn < TURNS; turn++) {
      await this.#random.pick(this.#acts)()
      if (this.#random.chance(0.5)) this.#page.step()
    }
    await this.#hearEverything()
    this.#desktop.letGo()
    await this.#comeToRest()
    await this.#openWhileMoving()
    expect(this.#page.host.errors).toEqual([])
  }

  readonly #acts: readonly Act[] = [
    () => this.#openWindow(),
    () => this.#drawWindow(this.#random.pick(this.#windows)),
    () => this.#drawWindow(this.#random.pick(this.#windows)),
    () => this.#openPopup(),
    () => this.#openPopup(),
    () => this.#openPopup(),
    () => this.#reposition(),
    () => this.#drawPopup(),
    () => this.#drawPopup(),
    () => this.#closePopup(),
    () => this.#closeWindow(),
    () => this.#changeLayout(),
    () => this.#focus(),
    () => this.#fill(),
    () => this.#pickUp(),
    () => this.#desktop.movePointer(this.#anywhere()),
    () => this.#desktop.letGo(this.#random.chance(0.3)),
    () => this.#touchHandle(),
    () => this.#touchHandle(),
    () => this.#desktop.scrollByUser(this.#random.below(800) - 400),
    () => this.#desktop.advance(this.#random),
    () => this.#desktop.advance(this.#random),
    () => this.#holdFrames(),
    () => this.#showFrames(),
    () => this.#loseFrames(),
    () => this.#page.setHidden(this.#random.chance(0.5)),
  ]

  /**
   * No popup waits for more than the frames of a page that the user sees, so all have their answers
   * while the windows still move.
   */
  async #hearEverything(): Promise<void> {
    if (this.#random.chance(0.5)) this.#page.setHidden(true)
    else this.#showFrames()
    await this.#page.until(
      () => this.#unheard().length === 0,
      () => `answers for ${this.#unheard().join(', ')}`,
    )
    this.#page.setHidden(false)
    this.#showFrames()
  }

  /** Everything stops moving, and the client answers all that it hears about that. */
  async #comeToRest(): Promise<void> {
    for (const window of this.#windows) window.needsFrame = true
    await this.#page.until(
      () => {
        this.#desktop.settle()
        const isUpToDate = !this.#answerConfigures()
        return isUpToDate && this.#misplaced().length === 0
      },
      () => `popups to be in their places:\n${this.#misplaced().join('\n')}`,
    )
  }

  /** The place must fit for good, even if the client can ask for it only once. */
  async #openWhileMoving(): Promise<void> {
    this.#random.pick([() => this.#changeLayout(), () => this.#focus()])()
    const parent = this.#random.pick(this.#windows)
    const popup = this.#newPopup(parent)
    await this.#page.send(this.#rules(popup, MAY_SLIDE), this.#open(popup))
    await this.#hearEverything()
    const { parentAt } = popup.told!
    await this.#comeToRest()
    expect(this.#placeOf(parent)).toEqual(parentAt!)
    expect(isOnPage(this.#page.popupBox(popup.surface)!)).toBe(true)
  }

  #onPlaced({ popupId, geometry }: PopupPlacement): void {
    const popup = this.#popups.find(({ role }) => role === popupId)
    if (popup) popup.told = { geometry, parentAt: this.#destinationOf(popup.parent) }
  }

  /** The popups that still wait for an answer. Those of a window that closes are gone with it. */
  #unheard(): readonly string[] {
    const events = this.#page.gate.events(CLIENT)
    return this.#popups.flatMap(({ role, tokens }) => {
      const own = events.filter(({ objectId }) => objectId === role)
      const heard = own.flatMap(({ opcode, args }) =>
        opcode === XdgPopupEvent.Repositioned ? [args[0]!] : [],
      )
      const isPlaced = own.some(({ opcode }) => opcode === XdgPopupEvent.Configure)
      expect(heard).toEqual(tokens.slice(0, heard.length))
      return isPlaced && heard.length === tokens.length ? [] : [`popup ${role}`]
    })
  }

  #misplaced(): readonly string[] {
    return this.#popups.flatMap((popup) => {
      const box = this.#page.popupBox(popup.surface)
      const parentAt = this.#placeOf(popup.parent)
      const { told, role } = popup
      if (!box || !parentAt || !told) return [`popup ${role} is not open`]
      const { geometry } = told
      const wanted = { ...geometry, x: parentAt.x + geometry.x, y: parentAt.y + geometry.y }
      if (!Bun.deepEquals(box, wanted)) {
        return [`popup ${role} is at ${JSON.stringify(box)}, not ${JSON.stringify(wanted)}`]
      }
      // Only a reactive popup follows when its window goes elsewhere than it did by then.
      const isBound = popup.isReactive || isSamePoint(told.parentAt, parentAt)
      const mustBeOnPage = popup.isKeptOnPage && isBound
      return mustBeOnPage && !isOnPage(box) ? [`popup ${role} leaves the page`] : []
    })
  }

  /** Where a window or popup is drawn. */
  #placeOf(drawn: FuzzWindow | FuzzPopup): PagePoint | null {
    if (isPopup(drawn)) return this.#page.popupAt(drawn.surface)
    const mount = this.#mountOf(drawn)
    if (!mount?.isConnected) return null
    const { left, top } = mount.getBoundingClientRect()
    return round({ x: left, y: top })
  }

  /** Where it will be once nothing moves any more. */
  #destinationOf(drawn: FuzzWindow | FuzzPopup): PagePoint | null {
    if (!isPopup(drawn)) {
      const mount = this.#mountOf(drawn)
      const at = mount && this.#desktop.destinationOf(mount)
      return at && round(at)
    }
    const origin = this.#destinationOf(drawn.parent)
    if (!origin || !drawn.told) return null
    const { x, y } = drawn.told.geometry
    return { x: origin.x + x, y: origin.y + y }
  }

  #mountOf({ surface }: FuzzWindow): FakeElement | null {
    const entry = Array.from(this.#page.host.mounts.values()).find(
      ({ dataset }) => dataset.surface === String(surface),
    )
    return (entry as unknown as FakeElement | undefined) ?? null
  }

  /** The window manager's name of a window that is open. */
  #idOf(window: FuzzWindow): string | null {
    const mount: unknown = this.#mountOf(window)
    for (const [id, element] of this.#page.host.mounts) if (element === mount) return id
    return null
  }

  #withOpenWindow(act: (id: string) => void): void {
    const ids = this.#windows.flatMap((window) => {
      const id = this.#idOf(window)
      return id !== null && this.#page.host.engine.get(id) ? [id] : []
    })
    if (ids.length > 0) act(this.#random.pick(ids))
  }

  async #openWindow(): Promise<void> {
    if (this.#windows.length === MAX_WINDOWS) return
    const ids = this.#newIds()
    const painter = this.#random.chance(0.5) ? new GpuPainter(this.#page, ids.surface) : null
    const window: FuzzWindow = { ...ids, painter, needsFrame: true }
    this.#windows.push(window)
    await this.#page.send(
      createSurface(ids.surface),
      getXdgSurface(ids.xdg, ids.surface),
      getToplevel(ids.xdg, ids.role),
      commit(ids.surface),
    )
    await painter?.bind()
  }

  async #drawWindow(window: FuzzWindow): Promise<void> {
    await this.#page.send(this.#frameOf(window))
  }

  /** Each frame answers the last configure. One with WebGPU waits until there is a binding for it. */
  #frameOf(window: FuzzWindow): readonly Uint8Array[] {
    const { painter, surface } = window
    const acks = this.#ack(window)
    window.needsFrame = painter?.isBound === false
    if (painter?.isRevoked) return acks.concat(painter.rebind())
    if (window.needsFrame) return acks
    return acks.concat(painter?.draw(WIDE) ?? draw(surface, Id.WideBuffer))
  }

  /** Whether the client still has something to draw in it. */
  #isBehind(window: FuzzWindow): boolean {
    const { painter, needsFrame, answered } = window
    return needsFrame || painter?.isRevoked === true || this.#serialOf(window) !== answered
  }

  async #closeWindow(): Promise<void> {
    if (this.#windows.length < 2) return
    const window = this.#random.pick(this.#windows)
    this.#windows.splice(this.#windows.indexOf(window), 1)
    const popups = this.#popups.filter((popup) => windowOf(popup) === window)
    for (const popup of popups) this.#popups.splice(this.#popups.indexOf(popup), 1)
    await this.#page.send(
      window.painter ? [window.painter.unbind()] : [],
      destroyToplevel(window.role),
      destroyXdgSurface(window.xdg),
      destroySurface(window.surface),
      popups.toReversed().flatMap((popup) => this.#destroy(popup)),
    )
  }

  async #openPopup(): Promise<void> {
    if (this.#popups.length === MAX_POPUPS) return
    const parents = (this.#windows as readonly (FuzzWindow | FuzzPopup)[]).concat(this.#popups)
    const popup = this.#newPopup(this.#random.pick(parents))
    await this.#page.send(this.#randomRules(popup), this.#open(popup))
  }

  #newPopup(parent: FuzzWindow | FuzzPopup): FuzzPopup {
    const popup: FuzzPopup = {
      ...this.#newIds(),
      parent,
      isKeptOnPage: false,
      isReactive: false,
      tokens: [],
      told: null,
    }
    this.#popups.push(popup)
    return popup
  }

  #open({ surface, xdg, role, parent }: FuzzPopup): readonly Uint8Array[] {
    return [
      createSurface(surface),
      getXdgSurface(xdg, surface),
      getPopup(xdg, role, parent.xdg),
      positioner(XdgPositionerRequest.Destroy),
      commit(surface),
    ]
  }

  async #reposition(): Promise<void> {
    if (this.#popups.length === 0) return
    const popup = this.#random.pick(this.#popups)
    const token = this.#nextId++
    popup.tokens.push(token)
    await this.#page.send(
      this.#randomRules(popup),
      repositionPopup(popup.role, token),
      positioner(XdgPositionerRequest.Destroy),
    )
  }

  #randomRules(popup: FuzzPopup): readonly Uint8Array[] {
    const isKeptOnPage = this.#random.chance(0.7)
    const adjustments = isKeptOnPage ? SlideX | SlideY | this.#random.pick(MORE_ADJUSTMENTS) : 0
    const rules = this.#rules(
      popup,
      positioner(XdgPositionerRequest.SetConstraintAdjustment, [adjustments]),
    )
    Object.assign(popup, { isKeptOnPage, isReactive: this.#random.chance(0.3) })
    return popup.isReactive ? rules.concat(REACTIVE) : rules
  }

  /** A positioner that opens the popup at any side of any part of its parent. */
  #rules(popup: FuzzPopup, adjustment: Uint8Array): readonly Uint8Array[] {
    const { below, pick } = this.#random
    const sides = Object.values(XdgPositionerAnchor)
    Object.assign(popup, { isKeptOnPage: true, isReactive: false })
    return [
      createPositioner,
      positioner(XdgPositionerRequest.SetSize, [1 + below(PAGE.width), 1 + below(PAGE.height)]),
      positioner(XdgPositionerRequest.SetAnchorRect, [
        below(400),
        below(400),
        below(100),
        below(100),
      ]),
      positioner(XdgPositionerRequest.SetAnchor, [pick(sides)]),
      positioner(XdgPositionerRequest.SetGravity, [pick(sides)]),
      adjustment,
    ]
  }

  async #drawPopup(): Promise<void> {
    if (this.#popups.length === 0) return
    const popup = this.#random.pick(this.#popups)
    const acks = this.#ack(popup)
    // A popup may draw only once it was told its place.
    if (popup.answered === 0) return
    await this.#page.send(acks, draw(popup.surface, Id.SmallBuffer))
  }

  async #closePopup(): Promise<void> {
    const popup = this.#popups.pop()
    if (popup) await this.#page.send(this.#destroy(popup))
  }

  #destroy({ surface, xdg, role }: FuzzPopup): readonly Uint8Array[] {
    return [destroyPopup(role), destroyXdgSurface(xdg), destroySurface(surface)]
  }

  /** Draws all that has a new configure. Returns whether there was any. */
  #answerConfigures(): boolean {
    const windows = this.#windows.filter((window) => this.#isBehind(window))
    const popups = this.#popups.filter((popup) => this.#serialOf(popup) !== popup.answered)
    const frames = windows
      .flatMap((window) => this.#frameOf(window))
      .concat(
        popups.flatMap((popup) => this.#ack(popup).concat(draw(popup.surface, Id.SmallBuffer))),
      )
    if (frames.length > 0) this.#page.gate.push(CLIENT, frames)
    return windows.length + popups.length > 0
  }

  #ack(drawn: Drawn): readonly Uint8Array[] {
    const serial = this.#serialOf(drawn)
    if (serial === drawn.answered) return []
    drawn.answered = serial
    return [ackSerial(drawn.xdg, serial)]
  }

  /** The serial of its last configure, or 0 before the first. */
  #serialOf({ xdg }: Drawn): number {
    const last = this.#page.gate
      .events(CLIENT)
      .findLast(({ objectId, opcode }) => objectId === xdg && opcode === XdgSurfaceEvent.Configure)
    return last?.args[0] ?? 0
  }

  #changeLayout(): void {
    const layout = this.#random.pick(LAYOUTS)
    this.#desktop.run({ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout })
  }

  #focus(): void {
    this.#withOpenWindow((id) => this.#desktop.run({ kind: WmCommandKind.Focus, id }))
  }

  #fill(): void {
    const state = this.#random.pick(FILLED_STATES)
    this.#withOpenWindow((id) => this.#desktop.run({ kind: WmCommandKind.ToggleState, id, state }))
  }

  #pickUp(): void {
    const { below } = this.#random
    const mounts = this.#windows.flatMap((window) => this.#mountOf(window) ?? [])
    const by = { x: below(1200) - 600, y: below(800) - 400 }
    if (mounts.length > 0) this.#desktop.pickUp(this.#random.pick(mounts), by)
  }

  #anywhere(): PagePoint {
    return { x: this.#random.below(PAGE.width), y: this.#random.below(PAGE.height) }
  }

  #touchHandle(): void {
    this.#withOpenWindow((id) => this.#desktop.touchHandle(id))
  }

  #holdFrames(): void {
    this.#page.host.display.hold = true
    this.#page.gpu.hold = true
  }

  #showFrames(): void {
    this.#page.letGo()
    this.#page.gpu.hold = false
    this.#page.gpu.show()
  }

  /** The WebGPU frames that are on their way never show. */
  #loseFrames(): void {
    this.#page.gpu.drop()
  }

  #newIds(): Drawn {
    return { surface: this.#nextId++, xdg: this.#nextId++, role: this.#nextId++, answered: 0 }
  }
}
