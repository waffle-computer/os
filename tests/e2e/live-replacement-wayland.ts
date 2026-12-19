import { expect, type Page } from '@playwright/test'
import {
  InterfaceName,
  WlCallbackEvent,
  WlPointerEvent,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlSurfaceRequest,
} from '../../src/compositor'
import { WorkerInType } from '../../src/compositor/worker-protocol'
import { bindWaylandGlobal, encodeWaylandReq } from '../wayland-helpers'
import { installBinary, sampleCanvasPixel, submit } from './console'
import { openWithoutTerminal } from './early'
import { assembleShmGuest, surfaceReq, type GuestStep } from './wayland-client'
import { ready } from './workspace'

const SEAT_GLOBAL = 6
const SEAT = 7
const POINTER = 8
const WINDOW = 10
const POOL = 20
const BLUE = 22
const RED = 23
const CALLBACK = 32
const BUTTON = { object: POINTER, opcode: WlPointerEvent.Button }
const FRAME = { object: CALLBACK, opcode: WlCallbackEvent.Done }
const PIXEL_BYTES = 4
const STRIDE = 64 * PIXEL_BYTES
const PATCH_START = 16 * (STRIDE + PIXEL_BYTES)
const SIZE = 40
const CANVAS = '.wayland-canvas'
const BLUE_PIXEL = [0x10, 0x20, 0xff, 0xff]
const RED_PIXEL = [0xff, 0x20, 0x10, 0xff]

// Two same-size views of the existing guest's blue picture with a red square at (16, 16).
function buffer(id: number, offset: number) {
  return encodeWaylandReq(POOL, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    offset,
    SIZE,
    SIZE,
    STRIDE,
    WlShmFormat.Xrgb8888,
  ])
}

function draw(id: number) {
  return [
    surfaceReq(WINDOW, WlSurfaceRequest.Attach, [id, 0, 0]),
    surfaceReq(WINDOW, WlSurfaceRequest.DamageBuffer, [0, 0, SIZE, SIZE]),
    surfaceReq(WINDOW, WlSurfaceRequest.Commit),
  ]
}

function guest() {
  const onClick: GuestStep = {
    after: BUTTON,
    requests: [
      surfaceReq(WINDOW, WlSurfaceRequest.Frame, [CALLBACK]),
      surfaceReq(WINDOW, WlSurfaceRequest.Commit),
    ],
  }
  return assembleShmGuest({
    title: 'Live replacement',
    steps: [
      {
        requests: [
          bindWaylandGlobal(SEAT_GLOBAL, InterfaceName.WlSeat, 7, SEAT),
          encodeWaylandReq(SEAT, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [POINTER]),
          buffer(BLUE, 0),
          buffer(RED, PATCH_START),
        ].concat(draw(BLUE)),
      },
      onClick,
      { after: FRAME, requests: draw(RED) },
      onClick,
      { after: FRAME, requests: draw(BLUE) },
      { after: BUTTON, requests: draw(RED) },
    ],
  })
}

// Install before the compositor starts. Hold only the real frame tick requested by the click.
// Releasing it inside the step makes the guest draw there, even on a very fast browser.
function observeDisplay(types: typeof WorkerInType) {
  const workers = new Set<Worker>()
  const stats = { starts: 0, portPairs: 0, stopped: 0 }
  function started(
    worker: Worker,
    ports: readonly Transferable[],
    listener: MessagePort,
    rects: MessagePort,
  ) {
    workers.add(worker)
    stats.starts++
    if (listener !== rects && ports.includes(listener) && ports.includes(rects)) stats.portPairs++
  }
  let armed = false
  let pending: (() => void) | undefined
  const post = Worker.prototype.postMessage
  const terminate = Worker.prototype.terminate
  Worker.prototype.postMessage = new Proxy(post, {
    apply(send, worker, args) {
      const message = args[0]
      if (message?.type === types.Init && message.listenerPort && message.readRectsPort) {
        const ports = Array.isArray(args[1]) ? args[1] : args[1]?.transfer
        started(worker, ports ?? [], message.listenerPort, message.readRectsPort)
      }
      if (armed && workers.has(worker) && message?.type === types.FrameTick) {
        armed = false
        pending = () => Reflect.apply(send, worker, args)
        return
      }
      return Reflect.apply(send, worker, args)
    },
  })
  Worker.prototype.terminate = function () {
    if (workers.has(this)) stats.stopped++
    terminate.call(this)
  }
  return {
    stats: () => ({ ...stats, workers: workers.size }),
    arm: () => {
      armed = true
    },
    held: () => Boolean(pending),
    release() {
      if (!pending) throw new Error('No frame tick to release')
      pending()
      pending = undefined
    },
  }
}

export async function openLiveDesktop(page: Page) {
  const emulator = await openWithoutTerminal(page)
  const probe = await page.evaluateHandle(observeDisplay, WorkerInType).finally(emulator.release)
  await ready(page)
  return probe
}

export async function launchClient(page: Page, probe: Awaited<ReturnType<typeof openLiveDesktop>>) {
  await installBinary(page, '/tmp/live-client', await guest())
  await submit(page, '/tmp/live-client')
  const canvas = page.locator(CANVAS)
  const pixel = () => sampleCanvasPixel(page, CANVAS, 10, 10)
  await expect.poll(pixel).toEqual(BLUE_PIXEL)
  await expect.poll(() => sampleCanvasPixel(page, CANVAS, 24, 24)).toEqual(RED_PIXEL)
  const original = await canvas.elementHandle()
  const sameClient = async () => {
    expect(
      await canvas.evaluate((node, saved) => node === saved, original),
      'same Wayland canvas',
    ).toBe(true)
    expect(await probe.evaluate((p) => p.stats())).toEqual({
      workers: 1,
      starts: 1,
      portPairs: 1,
      stopped: 0,
    })
  }
  return {
    sameClient,
    async arm() {
      await probe.evaluate((p) => p.arm())
      await canvas.click()
      await expect.poll(() => probe.evaluate((p) => p.held())).toBe(true)
    },
    async advance(first: boolean) {
      expect(await pixel()).toEqual(first ? BLUE_PIXEL : RED_PIXEL)
      await probe.evaluate((p) => p.release())
      await expect.poll(pixel).toEqual(first ? RED_PIXEL : BLUE_PIXEL)
      await sameClient()
    },
    async clickAgain() {
      await canvas.click()
      await expect.poll(pixel).toEqual(RED_PIXEL)
    },
  }
}
