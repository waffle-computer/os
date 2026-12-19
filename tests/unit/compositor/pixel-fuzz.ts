import { expect } from 'bun:test'
import { WlBufferEvent, WlSurfaceRequest } from '../../../src/compositor/index'
import type { DisplayHostShmFrame } from '../../../src/session/wayland'
import type { Page } from './page-harness'
import { createRandom, type Random } from './seeded-random'
import type { ModelRect } from './wayland-model'
import {
  CLIENT,
  commit,
  createBuffer,
  createPool,
  Id,
  makeSubsurface,
  setDesync,
  setScale,
  setSync,
  SMALL,
  surface,
  unmap,
  WIDE,
} from './worker-client'

const BYTES_PER_PIXEL = 4
const FIRST_NEW_ID = 100
const SIZES = [SMALL, WIDE]
/** Enough for the longest burst, next to all that the compositor keeps for a while. */
const BUFFERS_PER_SIZE = 48
const ROUNDS = 8
const CHUNKS_PER_ROUND = 8
const FEW_COMMITS = 4
const BURST_COMMITS = 12
const MAX_DAMAGE_RECTS = 3
const SCALES = [1, 2]

/** The pixels of a square frame. */
interface Picture {
  readonly size: number
  readonly pixels: Uint32Array
}

interface Buffer {
  readonly id: number
  readonly size: number
  /** Where its pixels start in the client's memory. */
  readonly start: number
  attached: number
  /** The releases it had before it was attached. The client has it back after one more. */
  releasesBefore: number
  /** Attached again while in use, so that a release no longer says which commit it is for. */
  isReattached: boolean
  picture: Picture | null
}

interface Drawn {
  readonly id: number
  /** What the client drew last, and with which buffer. */
  picture: Picture
  buffer: Buffer | null
  isHidden: boolean
  /** The client's, which the surface shows its frames at from the next commit on. */
  scale: number
  /** Every frame that the client committed, the oldest first. */
  readonly frames: Picture[]
  /** The latest of those that has been on screen. */
  shown: number
  onScreen: Picture | null
}

function isSame(a: Picture, b: Picture): boolean {
  return a.size === b.size && a.pixels.every((pixel, index) => pixel === b.pixels[index])
}

function fill({ size, pixels }: Picture, rect: ModelRect, color: number): void {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    pixels.fill(color, y * size + rect.x, y * size + rect.x + rect.width)
  }
}

/** The smallest part of a surface at this scale that covers a part of its buffer. */
function onSurface({ x, y, width, height }: ModelRect, scale: number): ModelRect {
  const [left, top] = [Math.floor(x / scale), Math.floor(y / scale)]
  return {
    x: left,
    y: top,
    width: Math.ceil((x + width) / scale) - left,
    height: Math.ceil((y + height) / scale) - top,
  }
}

/** Rows of numbers, each the frame that last changed the pixel. */
function describePicture({ size, pixels }: Picture): string {
  const rows = Array.from({ length: size }, (_, y) =>
    Array.from(pixels.subarray(y * size, (y + 1) * size), (pixel) => String(pixel).padStart(4)),
  )
  return rows.map((row) => row.join('')).join('\n')
}

/** What a canvas shows once a frame is on it. A frame may bring only what changed. */
function paint(below: Picture | null, frame: DisplayHostShmFrame): Picture | null {
  const source = new Uint32Array(frame.pixels)
  const { width: size, packedRects } = frame
  if (!packedRects) return { size, pixels: source }
  if (below?.size !== size) return null
  const pixels = below.pixels.slice()
  for (const { x, y, width, height, byteOffset, stride } of packedRects) {
    for (let row = 0; row < height; row++) {
      const start = (byteOffset + row * stride) / BYTES_PER_PIXEL
      pixels.set(source.subarray(start, start + width), (y + row) * size + x)
    }
  }
  return { size, pixels }
}

/**
 * Draws a window, a subsurface and one in that in real memory, a few rectangles with each commit,
 * and names no more damage than that. At times it sends many frames at once, or changes a scale. Reads and frames are held back at
 * random, and some frames fail. Whatever comes on screen must be a frame that the client drew, and
 * none from before the last one shown.
 */
export class PixelFuzz {
  readonly #page: Page
  readonly #random: Random
  readonly #memory = new Uint32Array(SIZES.length * BUFFERS_PER_SIZE * WIDE * WIDE)
  readonly #buffers: readonly Buffer[]
  readonly #window = this.#newSurface(Id.Parent)
  readonly #child = this.#newSurface(Id.Child)
  readonly #grandchild = this.#newSurface(Id.Grandchild)
  readonly #surfaces = [this.#window, this.#child, this.#grandchild]
  readonly #log: string[] = []
  readonly #faults: string[] = []
  /** How often the client has got each buffer back, as it knew when it last read its events. */
  #released = new Map<number, number>()
  #frame = 0
  #chunk: Uint8Array[] = []

  constructor(page: Page, seed: number) {
    this.#page = page
    this.#random = createRandom(seed)
    this.#buffers = SIZES.flatMap((size, kind) =>
      Array.from({ length: BUFFERS_PER_SIZE }, (_, index) => {
        const slot = kind * BUFFERS_PER_SIZE + index
        return {
          id: FIRST_NEW_ID + 1 + slot,
          size,
          start: slot * WIDE * WIDE,
          attached: 0,
          releasesBefore: -1,
          isReattached: false,
          picture: null,
        }
      }),
    )
    page.gate.useMemory(this.#memory)
    page.host.display.onScreen = (id, frame) => this.#show(id, frame)
    page.answersLate = this.#random.chance(0.5)
  }

  #newSurface(id: number): Drawn {
    const picture = { size: WIDE, pixels: new Uint32Array(WIDE * WIDE) }
    return {
      id,
      picture,
      buffer: null,
      isHidden: false,
      scale: 1,
      frames: [],
      shown: 0,
      onScreen: null,
    }
  }

  async run(): Promise<void> {
    await this.#page.send(
      [createPool(FIRST_NEW_ID, this.#memory.byteLength)],
      this.#buffers.map(({ id, size, start }) =>
        createBuffer(id, size, FIRST_NEW_ID, start * BYTES_PER_PIXEL),
      ),
      [makeSubsurface(Id.ChildSub, Id.Child, Id.Parent), setDesync(Id.ChildSub)],
      [makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child), setDesync(Id.GrandchildSub)],
    )
    try {
      for (let round = 0; round < ROUNDS; round++) await this.#round()
    } catch (error) {
      throw new Error(`${this.#log.join('\n')}\n${String(error)}`)
    }
  }

  async #round(): Promise<void> {
    for (let chunk = 0; chunk < CHUNKS_PER_ROUND; chunk++) {
      const isBurst = this.#random.chance(0.3)
      const commits = isBurst ? BURST_COMMITS + this.#random.below(BURST_COMMITS) : FEW_COMMITS
      const target = this.#random.pick(this.#surfaces)
      for (let count = 0; count < commits; count++) {
        this.#step(isBurst ? target : this.#random.pick(this.#surfaces))
      }
      await this.#flush()
      await this.#pageStep()
      this.#check()
    }
    await this.#catchUp()
  }

  async #flush(): Promise<void> {
    await this.#page.send(this.#chunk.splice(0))
    this.#readEvents()
    this.#log.push('--')
  }

  #do(what: string, ...requests: readonly Uint8Array[]): void {
    this.#log.push(what)
    this.#chunk.push(...requests)
  }

  #step(drawn: Drawn): void {
    const { chance } = this.#random
    if (drawn !== this.#window && chance(0.1)) {
      const sub = drawn === this.#child ? Id.ChildSub : Id.GrandchildSub
      const isSync = chance(0.5)
      this.#do(`${isSync ? 'sync' : 'desync'} ${sub}`, (isSync ? setSync : setDesync)(sub))
      return
    }
    if (chance(0.1)) {
      drawn.scale = this.#random.pick(SCALES)
      this.#do(`scale ${drawn.id} by ${drawn.scale}`, setScale(drawn.id, drawn.scale))
    }
    if (drawn !== this.#window && chance(0.05)) {
      this.#do(`hide ${drawn.id}`, ...unmap(drawn.id))
      drawn.isHidden = true
      return
    }
    if (chance(0.1)) {
      this.#do(`commit ${drawn.id}`, commit(drawn.id))
      return
    }
    if (chance(0.15) && this.#attachAgain(drawn)) return
    this.#draw(drawn)
  }

  /** Commits the same frame once more. The client may, as long as it draws nothing in the buffer. */
  #attachAgain(drawn: Drawn): boolean {
    const { buffer } = drawn
    if (!buffer || buffer.picture !== drawn.picture) return false
    buffer.isReattached = true
    this.#attach(drawn, buffer, [])
    return true
  }

  /** Draws a few rectangles over the last frame, or all of a new one in another size. */
  #draw(drawn: Drawn): void {
    const size = this.#random.chance(0.15) ? this.#random.pick(SIZES) : drawn.picture.size
    const [buffer] = this.#freeBuffers(size)
    if (!buffer) return
    buffer.releasesBefore = this.#releasesOf(buffer)
    const color = ++this.#frame
    const isResized = size !== drawn.picture.size
    const pixels = isResized
      ? new Uint32Array(size * size).fill(color)
      : drawn.picture.pixels.slice()
    const picture = { size, pixels }
    const damage = Array.from({ length: 1 + this.#random.below(MAX_DAMAGE_RECTS) }, () =>
      this.#randomRect(size),
    )
    for (const rect of damage) fill(picture, rect, color)
    this.#memory.set(pixels, buffer.start)
    buffer.picture = picture
    drawn.picture = picture
    this.#attach(drawn, buffer, damage)
  }

  #attach(drawn: Drawn, buffer: Buffer, damage: readonly ModelRect[]): void {
    buffer.attached++
    drawn.buffer = buffer
    drawn.isHidden = false
    drawn.frames.push(drawn.picture)
    const isOnSurface = this.#random.chance(0.5)
    const request = isOnSurface ? WlSurfaceRequest.Damage : WlSurfaceRequest.DamageBuffer
    const named = isOnSurface ? damage.map((rect) => onSurface(rect, drawn.scale)) : damage
    this.#do(
      `draw ${drawn.id}, buffer ${buffer.id} of ${buffer.size}, ` +
        `${isOnSurface ? 'surface' : 'buffer'} damage ${JSON.stringify(named)}`,
      surface(drawn.id, WlSurfaceRequest.Attach, [buffer.id, 0, 0]),
      ...named.map(({ x, y, width, height }) => surface(drawn.id, request, [x, y, width, height])),
      commit(drawn.id),
    )
  }

  #randomRect(size: number): ModelRect {
    const { below: roll } = this.#random
    const x = roll(size)
    const y = roll(size)
    return { x, y, width: 1 + roll(size - x), height: 1 + roll(size - y) }
  }

  #freeBuffers(size: number): readonly Buffer[] {
    return this.#buffers.filter((buffer) => buffer.size === size && this.#isBack(buffer))
  }

  #isBack(buffer: Buffer): boolean {
    return !buffer.isReattached && this.#releasesOf(buffer) > buffer.releasesBefore
  }

  #releasesOf({ id }: Buffer): number {
    return this.#released.get(id) ?? 0
  }

  #readEvents(): void {
    const counts = new Map<number, number>()
    for (const { objectId, opcode } of this.#page.gate.events(CLIENT)) {
      if (opcode === WlBufferEvent.Release) counts.set(objectId, (counts.get(objectId) ?? 0) + 1)
    }
    this.#released = counts
  }

  async #pageStep(): Promise<void> {
    const [what, step] = this.#random.pick(this.#pageSteps())
    this.#log.push(`(${what})`)
    step()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  /** Holds work back, lets some of it go on, or fails the frames on their way to the screen. */
  #pageSteps(): readonly (readonly [string, () => void])[] {
    const { gate, host } = this.#page
    const { display } = host
    const size = this.#random.pick(SIZES)
    const hold = () => (display.hold = true)
    const fail = () => display.fail(new Error('the display lost the frame'))
    return [
      ['nothing', () => {}],
      ['animation frame', () => this.#page.step()],
      [`hold reads of ${size}`, () => gate.hold(size)],
      [`hold reads of ${size}`, () => gate.hold(size)],
      ['release reads', () => gate.release()],
      ['hold frames', hold],
      ['hold frames', hold],
      ['show frames', () => display.settle()],
      ['lose frames', fail],
      ['lose frames', fail],
    ]
  }

  /** A frame is on a canvas, or the canvas shows nothing any more. */
  #show(id: number, frame: DisplayHostShmFrame | null): void {
    const canvas = this.#page.host.display.canvases.get(id)
    const drawn = this.#surfaces.find((one) => canvas?.dataset.surface === String(one.id))
    if (!drawn) return
    const before = drawn.onScreen
    drawn.onScreen = frame && paint(before, frame)
    if (!frame) return
    const picture = drawn.onScreen
    if (!picture) {
      this.#faults.push(`${drawn.id} got a part of a frame, and has nothing of that size below it`)
      return
    }
    const found = drawn.frames.findIndex(
      (candidate, index) => index >= drawn.shown && isSame(candidate, picture),
    )
    if (found >= 0) {
      drawn.shown = found
      return
    }
    this.#faults.push(
      `${drawn.id} shows what its client never drew, or drew before:\n${describePicture(picture)}`,
    )
  }

  #check(): void {
    expect(this.#faults).toEqual([])
    expect(this.#page.early).toEqual([])
  }

  /** Every surface draws once more, and the page gets all of that. */
  async #catchUp(): Promise<void> {
    this.#log.push('(catch up)')
    this.#page.letGo()
    this.#do('desync', setDesync(Id.ChildSub), setDesync(Id.GrandchildSub))
    await this.#flush()
    await this.#until(
      () => SIZES.every((size) => this.#freeBuffers(size).length >= this.#surfaces.length),
      () => 'a buffer for each surface',
    )
    for (const drawn of this.#surfaces.toReversed()) this.#draw(drawn)
    await this.#flush()
    for (const drawn of this.#surfaces) {
      await this.#until(
        () => drawn.onScreen !== null && isSame(drawn.onScreen, drawn.picture),
        () => `the last frame of ${drawn.id}, ${this.#compare(drawn)}`,
      )
    }
    await this.#getAllBack()
    this.#check()
  }

  #compare({ picture, onScreen }: Drawn): string {
    const shown = onScreen ? describePicture(onScreen) : 'nothing'
    return `which is\n${describePicture(picture)}\nand not\n${shown}`
  }

  /** The client gets every buffer back, and none more often than it attached it. */
  async #getAllBack(): Promise<void> {
    const missing = () =>
      this.#buffers.filter((buffer) => this.#releasesOf(buffer) <= buffer.releasesBefore)
    await this.#until(
      () => missing().length === 0,
      () => `the release of the buffers ${missing().map(({ id }) => id)}`,
    )
    // No commit is left, so this reads what there is of those that were attached again.
    await this.#flush()
    for (const buffer of this.#buffers) {
      expect(this.#releasesOf(buffer)).toBeLessThanOrEqual(buffer.attached)
      buffer.isReattached = false
    }
  }

  /** Runs the page and the client until the condition holds. */
  async #until(condition: () => boolean, what: () => string): Promise<void> {
    await this.#page.until(() => {
      this.#readEvents()
      return condition()
    }, what)
  }
}
