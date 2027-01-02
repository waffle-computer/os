import { expect, type Page } from '@playwright/test'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerInMessage,
  type WorkerOutMessage,
} from '../../src/compositor/worker-protocol'
import type { ToplevelConfigureSpec } from '../../src/compositor/xdg'
import { TITLE_HEIGHT } from '../../src/desktop/contracts'
import type { WindowRect } from '../../src/wm'
import { sampleCanvasPixel } from './console'
import { MARK } from './marked-shm'
import type { ShadowMargins } from './wayland-resizable'

interface Observations {
  configure?: ToplevelConfigureSpec
  answers?: number
  pointer?: { x: number; y: number }
  disconnected?: boolean
  compositorError?: boolean
}

declare global {
  interface Window {
    edges: Observations
  }
}

interface MessageTypes {
  input: typeof WorkerInType
  output: typeof WorkerOutType
}

/** Watch the same configure, acknowledgement and surface coordinates as the compositor. */
function observe({ input, output }: MessageTypes) {
  const edges: Observations = {}
  window.edges = edges
  let pending: { id: number; answers: number } | undefined
  function received({ data }: MessageEvent<WorkerOutMessage>) {
    if (data?.type === output.ClientDisconnected) edges.disconnected = true
    if (data?.type === output.Error) edges.compositorError = true
    if (data?.type !== output.SurfaceCommit) return
    pending = { id: data.commitId, answers: data.payload.answers }
  }
  Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
    apply(post, target: Worker, args) {
      const message = args[0] as WorkerInMessage
      if (message?.type === input.Init && message.listenerPort)
        target.addEventListener('message', received)
      if (message?.type === input.CommitDone && pending?.id === message.commitId)
        edges.answers = pending.answers
      if (message?.type === input.ConfigureToplevel) edges.configure = message.configure
      if (message?.type === input.PointerEnter || message?.type === input.PointerMotion) {
        edges.pointer = { x: message.x, y: message.y }
      }
      return Reflect.apply(post, target, args)
    },
  })
}

export function observeEdges(page: Page) {
  return page.addInitScript(observe, { input: WorkerInType, output: WorkerOutType })
}

export function phoneWindow() {
  const windows = document.querySelectorAll('.wayland-window')
  const rect = windows.length === 1 ? windows[0]!.getClientRects()[0] : undefined
  const { configure, answers, disconnected, compositorError } = window.edges
  return {
    windows: windows.length,
    box: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
    requested: configure?.wmSerial,
    answers,
    disconnected,
    compositorError,
  }
}

function geometry(m: ShadowMargins) {
  const win = document.querySelector('.wayland-window')!
  const canvas = win.querySelector('canvas')!
  const { configure, answers } = window.edges
  if (!configure || answers !== configure.wmSerial || win.getAnimations().length) return null
  const { width, height } = configure
  const rect = (el: Element) => {
    const r = el.getBoundingClientRect()
    return { x: r.left, y: r.top, width: r.width, height: r.height }
  }
  const surface = rect(canvas)
  if (
    Math.round(surface.width) !== width + m.left + m.right ||
    Math.round(surface.height) !== height + m.top + m.bottom
  )
    return null
  const frame = rect(win)
  const body = rect(win.querySelector('.wos-win-body')!)
  const title = rect(win.querySelector('.wos-win-bar')!).height
  return { frame, title, body, surface, width, height, scale: devicePixelRatio }
}

/** Read actual screen pixels, including any occlusion and clipping done after the canvas was drawn. */
async function stripes({ png, box, scale }: { png: string; box: WindowRect; scale: number }) {
  const img = new Image()
  img.src = 'data:image/png;base64,' + png
  await img.decode()
  const ctx = new OffscreenCanvas(1, 1).getContext('2d')!
  const x = Math.round((box.x + box.width / 2) * scale)
  const y = Math.floor((box.y + box.height / 2) * scale)
  const right = Math.round((box.x + box.width) * scale)
  const bottom = Math.round((box.y + box.height) * scale)
  const rgb = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= img.width || py >= img.height) return null
    ctx.drawImage(img, px, py, 1, 1, 0, 0, 1, 1)
    const { data } = ctx.getImageData(0, 0, 1, 1)
    return [data[0]!, data[1]!, data[2]!] as const
  }
  return {
    right: Array.from({ length: 4 }, (_, i) => rgb(right - 1 - i, y)),
    bottom: Array.from({ length: 5 }, (_, i) => rgb(x, bottom - 1 - i)),
    corner: rgb(right - 1, bottom - 1),
    outside: [rgb(right + 1, y), rgb(x, bottom + 1)],
  }
}

const BLUE = [0, 0, 255]
const RED = [255, 0, 0]
const GREEN = [16, 208, 64]
const MAGENTA = [255, 0, 255]

export async function expectEdges(
  page: Page,
  m: ShadowMargins,
  decorated: boolean,
  {
    frameHeight,
    titleBarHeightPx = TITLE_HEIGHT,
  }: { frameHeight?: number; titleBarHeightPx?: number } = {},
) {
  const read = () => page.evaluate(geometry, m)
  await expect
    .poll(async () => (await read())?.frame.height)
    .toEqual(frameHeight ?? expect.any(Number))
  const { frame, title, body, surface, width, height, scale } = (await read())!
  const expectedTitle = decorated ? Math.min(titleBarHeightPx, frame.height - 1) : 0
  const box = { x: frame.x, y: frame.y + expectedTitle, width, height }
  expect(width).toBe(frame.width)
  expect(height).toBe(frame.height - expectedTitle)
  const at = (x: number, y: number) =>
    sampleCanvasPixel(page, '.wayland-canvas', x + m.left, y + m.top)
  // The canvas can still be transparent while a resized backing buffer reaches the page.
  await expect
    .poll(() =>
      Promise.all([at(width - 1, Math.floor(height / 2)), at(Math.floor(width / 2), height - 1)]),
    )
    .toEqual([BLUE.concat(255), RED.concat(255)])
  const png = (await page.screenshot({ scale: 'device' })).toString('base64')
  const paint = await page.evaluate(stripes, { png, box, scale })
  expect(paint.outside).not.toContainEqual(MAGENTA)
  if (scale === 1) {
    expect(paint.right.slice(0, MARK.right)).toEqual([BLUE, BLUE])
    expect(paint.corner).toEqual(BLUE)
    expect(paint.bottom.slice(0, Math.min(MARK.bottom, height))).toEqual(
      Array.from({ length: Math.min(MARK.bottom, height) }, () => RED),
    )
    if (height > MARK.bottom) expect(paint.bottom[MARK.bottom]).toEqual(GREEN)
  } else {
    // The outermost device pixel can straddle a CSS boundary. It still belongs to the
    // stripe, and each stripe must also have a solid sample.
    const [rightRed, rightGreen, rightBlue] = paint.right[0]!
    const [bottomRed, bottomGreen, bottomBlue] = paint.bottom[0]!
    expect(rightBlue).toBeGreaterThan(rightRed + rightGreen)
    expect(bottomRed).toBeGreaterThan(bottomGreen + bottomBlue)
    expect(paint.right).toContainEqual(BLUE)
    expect(paint.bottom).toContainEqual(RED)
  }
  expect(title).toBe(expectedTitle)
  expect(body.x).toBeCloseTo(box.x)
  expect(body.y).toBeCloseTo(box.y)
  expect(body.width).toBeCloseTo(box.width)
  expect(body.height).toBeCloseTo(box.height)
  expect(surface.x + m.left).toBeCloseTo(box.x)
  expect(surface.y + m.top).toBeCloseTo(box.y)
  return box
}

/** Real mouse input at the last reachable CSS pixel and the first pixel owned by each grip. */
export async function expectInput(
  page: Page,
  box: WindowRect,
  m: ShadowMargins,
  floating: boolean,
) {
  const { width, height } = box
  const cx = Math.floor(width / 2)
  const cy = Math.floor(height / 2)
  const move = async (x: number, y: number) => {
    await page.evaluate(() => {
      delete window.edges.pointer
    })
    await page.mouse.move(box.x + x, box.y + y)
    return page.evaluate(() => window.edges.pointer)
  }
  const grip = floating ? 6 : 0
  for (const [x, y] of [
    [grip, 0],
    [width - grip - 1, 0],
    [grip, cy],
    [cx, 0],
    [width - grip - 1, cy],
    [cx, height - grip - 1],
  ] as const) {
    const sent = await move(x, y)
    expect(sent, `client input at (${x}, ${y})`).toBeDefined()
    expect(sent?.x).toBeCloseTo(m.left + x)
    expect(sent?.y).toBeCloseTo(m.top + y)
  }
  if (!floating) return
  for (const [x, y, side] of [
    [grip - 1, cy, 'w'],
    [width - grip, cy, 'e'],
    [cx, height - grip, 's'],
  ] as const) {
    expect(await move(x, y)).toBeUndefined()
    await expect(page.locator(`.wayland-window .wos-resize-${side}:hover`)).toHaveCount(1)
  }
}
