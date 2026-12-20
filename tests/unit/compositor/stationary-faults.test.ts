import { expect, spyOn, test } from 'bun:test'
import { MAIN_OUTPUT } from '../../../src/wm'
import {
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
} from '../../../src/compositor/worker-protocol'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { makeRegistration, makeShmCommit, WINDOW_ID } from './host-harness'
import { installStationary } from './stationary-host'

const CONTROL = 40
const MARKER = 10
const CHILD = 13
const SECOND_WINDOW = 'wl-2'
const page = installStationary()

async function open(surfaceId: number) {
  const { h } = page()
  const registration = makeRegistration({
    surfaceId,
    toplevelId: surfaceId + 1,
    minWidth: 0,
    minHeight: 0,
  })
  h.deliver({ type: WorkerOutType.ToplevelRegistered, registration })
  await send(surfaceId, makeShmCommit(64, 64, { surfaceId }))
}

async function send(commitId: number, payload: SurfaceCommitPayload) {
  const { h } = page()
  h.deliver({ type: WorkerOutType.SurfaceCommit, commitId, payload })
  await h.flush()
}

function installed() {
  return page()
    .proof.read()
    .events.filter(({ op }) => op === 'installed')
    .map(({ commitId }) => commitId)
}

function expectClosed() {
  const { h, views, proof, display } = page()
  expect(h.engine.windowCount).toBe(0)
  expect(h.host.focusedWindowId).toBeNull()
  expect(views.mountOf(WINDOW_ID)).toBeUndefined()
  expect(views.mountOf(SECOND_WINDOW)).toBeUndefined()
  expect(proof.read()).toMatchObject({ roots: 0, images: 0, held: false })
  expect(h.posted.filter(({ type }) => type === WorkerInType.Dispose)).toHaveLength(1)
  for (const { target, canvas } of display.outputs) {
    if (!target) continue
    expect(target.host.isConnected).toBe(false)
    expect(canvas?.isConnected).toBeFalsy()
    expect(h.host.acceptsInput(target.host)).toBe(false)
    expect(page().hit(target.host, 4, 4)).toEqual([])
  }
}

function expectDrained() {
  expectClosed()
  const { proof, display } = page()
  expect(proof.read().active).toBe(0)
  for (const output of display.outputs) {
    expect(output.pending.size).toBe(0)
    expect(output.disposals).toBe(1)
  }
}

test('losing the idle control revokes both roots before the marker receipt and drain', async () => {
  const { display, h, proof, replies } = page()
  await open(CONTROL)
  const [idle] = display.outputs
  const drain = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  idle!.drain = drain.promise
  display.onOpen = (output) => {
    output.receipt = receipt.promise
    output.drain = drain.promise
  }
  try {
    await open(MARKER)
    const active = display.outputs[1]!
    expect(installed()).toEqual([CONTROL, MARKER])
    expect(replies).toEqual([{ type: WorkerInType.CommitDone, commitId: CONTROL }])
    expect(h.host.focusedWindowId).toBe(WINDOW_ID)
    expect(page().hit(idle!.target!.host, 4, 4)).toEqual([CONTROL])
    expect(page().hit(active.target!.host, 4, 4)).toEqual([MARKER])
    idle!.lose()
    expectClosed()
    active.lose()
    receipt.reject(Error('No receipt'))
    await h.flush()
    expect(proof.read().active).toBeGreaterThan(0)
  } finally {
    receipt.resolve()
    drain.resolve()
  }
  await h.flush()
  expectDrained()
  expect(replies).toEqual([{ type: WorkerInType.CommitDone, commitId: CONTROL }])
})

async function stageGroup(retireBeforeHold: boolean) {
  const { display, h, proof } = page()
  await open(CONTROL)
  await open(MARKER)
  const marker = display.outputs[1]!
  if (retireBeforeHold) marker.afterStage = () => marker.lose()
  proof.arm()
  h.deliver({
    type: WorkerOutType.SurfaceTreeCommit,
    commitId: 7,
    group: 1,
    updates: [
      makeShmCommit(64, 64, {
        commitSeq: 2,
        subsurfacesAbove: [{ surfaceId: CHILD, link: 1, incarnation: 1, x: 3, y: 3 }],
      }),
      makeShmCommit(8, 8, { surfaceId: CHILD }),
    ],
  })
  await h.flush()
  return marker
}

test('retirement during upload completion cannot leave a late group waiting on the hold', async () => {
  const marker = await stageGroup(true)
  expect(marker.retired.aborted).toBe(true)
  expectDrained()
  expect(installed()).toEqual([CONTROL, MARKER])
})

test('retirement releases a held group even without another display result', async () => {
  const { h, proof, replies } = page()
  const marker = await stageGroup(false)
  expect(proof.read().held).toBe(true)
  expect(marker.pending.size).toBe(1)
  marker.lose()
  await h.flush()
  expectDrained()
  expect(installed()).toEqual([CONTROL, MARKER])
  expect(replies).toHaveLength(2)
})

test('a declined first bitmap leaves no configure, focus, placement, persistence or input', async () => {
  const { display, h, focuses, replies, views } = page()
  display.onOpen = (output) => {
    output.refuse = true
  }
  const snapshot = h.engine.serialize()
  const before = h.engine.frame.get()
  await open(CONTROL)
  const output = display.outputs[0]!
  expect(output.preflights).toBe(1)
  expect(output.decisions).toHaveLength(0)
  expect(views.mountOf(WINDOW_ID)).toBeUndefined()
  expect(h.engine.frame.get()).toBe(before)
  expect(h.engine.serialize()).toEqual(snapshot)
  expect(h.engine.focusedId).toBeNull()
  expect(focuses).toEqual([])
  expect(h.posted.some(({ type }) => type === WorkerInType.ConfigureToplevel)).toBe(false)
  expect(page().hit(output.target!.host, 4, 4)).toEqual([])
  expect(installed()).toEqual([])
  expect(replies.map(({ type }) => type)).toEqual([
    WorkerInType.SurfaceFullRefresh,
    WorkerInType.CommitDone,
  ])
  output.refuse = false
  await send(2, makeShmCommit(64, 64, { surfaceId: CONTROL, commitSeq: 2 }))
  expect(installed()).toEqual([2])
  expect(page().hit(views.mountOf(WINDOW_ID)!, 4, 4)).toEqual([CONTROL])
})

test('losing the control registration after preflight cannot publish the marker', async () => {
  const { display, views } = page()
  await open(CONTROL)
  const control = views.mountOf(WINDOW_ID)!
  display.onOpen = (output) => {
    output.beforeInstall = () => {
      views.unregisterMount(WINDOW_ID, control)
      views.registerMount(WINDOW_ID, control)
    }
  }
  await open(MARKER)
  expect(display.outputs[1]!.decisions).toHaveLength(1)
  expect(installed()).toEqual([CONTROL])
  expectDrained()
})

test('a throwing configure effect after consumption revokes the partially mapped window', async () => {
  const { h, display } = page()
  const configure = spyOn(h.host, 'handleWindowConfigure').mockImplementation(() => {
    throw Error('Failed in WM effects')
  })
  try {
    await open(MARKER)
    expect(configure).toHaveBeenCalledTimes(1)
    expect(display.outputs[0]!.decisions).toHaveLength(1)
    expect(installed()).toEqual([])
    expectDrained()
  } finally {
    configure.mockRestore()
  }
})

test('ending the exact presentation cancels an outstanding frame without running it', async () => {
  const { h, presentation, display } = page()
  display.onOpen = (output) => {
    output.pauseFrame = true
  }
  await open(MARKER)
  const { signal } = display.outputs[0]!.target!
  expect(signal.aborted).toBe(false)
  presentation.abort()
  expect(signal.aborted).toBe(true)
  await h.flush()
  expect(installed()).toEqual([])
  expectDrained()
})

test('an open failure leaves no cached rejected output or live private session', async () => {
  const { h, display } = page()
  display.failOpen = true
  await open(MARKER)
  expect(h.errors.join()).toContain('Failed to open output')
  expectDrained()
  display.failOpen = false
  await send(2, makeShmCommit(64, 64, { commitSeq: 2 }))
  expect(display.outputs).toEqual([])
  expect(installed()).toEqual([])
})

function frameTicks() {
  return page().h.posted.filter(({ type }) => type === WorkerInType.FrameTick).length
}

function registerMarker() {
  const { h } = page()
  const registration = makeRegistration({
    surfaceId: MARKER,
    toplevelId: MARKER + 1,
    minWidth: 0,
    minHeight: 0,
  })
  h.deliver({ type: WorkerOutType.ToplevelRegistered, registration })
}

test('cold install flushes FrameTick once in-frame while steady repaints stay rAF-paced', async () => {
  const { frames } = page()
  registerMarker()
  await send(1, makeShmCommit(64, 64, { surfaceId: MARKER, hasFrameCallbacks: true }))
  expect(frameTicks()).toBe(1)
  expect(frames.pending).toBe(0)
  frames.tick()
  expect(frameTicks()).toBe(1)

  await send(2, makeShmCommit(64, 64, { surfaceId: MARKER, commitSeq: 2, hasFrameCallbacks: true }))
  expect(frameTicks()).toBe(1)
  expect(frames.pending).toBe(1)
  frames.tick()
  expect(frameTicks()).toBe(2)
  frames.tick()
  expect(frameTicks()).toBe(2)
})

test('refused cold install falls back to rAF FrameTick and disposal suppresses queued ticks', async () => {
  const { h, display, frames } = page()
  display.onOpen = (output) => {
    output.refuse = true
  }
  registerMarker()
  await send(1, makeShmCommit(64, 64, { surfaceId: MARKER, hasFrameCallbacks: true }))
  expect(frameTicks()).toBe(0)
  expect(frames.pending).toBe(1)
  frames.tick()
  expect(frameTicks()).toBe(1)

  const output = display.outputs[0]!
  output.refuse = false
  const receipt = Promise.withResolvers<void>()
  output.receipt = receipt.promise
  h.deliver({
    type: WorkerOutType.SurfaceCommit,
    commitId: 2,
    payload: makeShmCommit(64, 64, { surfaceId: MARKER, commitSeq: 2, hasFrameCallbacks: true }),
  })
  while (output.decisions.length === 0) await Promise.resolve()
  h.host.dispose()
  receipt.resolve()
  await h.flush()
  frames.tick()
  expect(frameTicks()).toBe(1)
})

async function openCrossingPair() {
  const { display, views } = page()
  display.onOpen = (output) => {
    output.allowLifecycle = true
  }
  const secondary = page().attachSecondary()
  await open(CONTROL)
  await open(MARKER)
  const controlHost = views.mountOf(WINDOW_ID)! as unknown as FakeElement
  controlHost.focus()
  return { secondary, controlHost }
}

function pressAndLeave(host: FakeElement) {
  host.dispatchEvent(new FakeEvent('pointerdown', { clientX: 4, clientY: 4, buttons: 1 }))
  host.dispatchEvent(new FakeEvent('pointerleave', { clientX: 80, clientY: 80, buttons: 1 }))
}

test('hiding Main with B visible allows unlink and repaints on Main without tearing down outputs', async () => {
  const { h, proof, views } = page()
  const { secondary } = await openCrossingPair()
  h.deliver({
    type: WorkerOutType.SurfaceTreeCommit,
    commitId: 100,
    group: 1,
    updates: [
      makeShmCommit(64, 64, {
        surfaceId: CONTROL,
        commitSeq: 2,
        subsurfacesAbove: [{ surfaceId: CHILD, link: 1, incarnation: 1, x: 4, y: 4 }],
      }),
      makeShmCommit(8, 8, { surfaceId: CHILD }),
    ],
  })
  await h.flush()
  expect(await proof.move('B')).toBe(true)
  expect(views.registered(SECOND_WINDOW, views.mountOf(SECOND_WINDOW)!)).toBe(secondary.dest.id)

  const mainDoc = h.overlay.ownerDocument as unknown as { visibilityState: string }
  mainDoc.visibilityState = 'hidden'
  expect(secondary.doc.visibilityState).toBe('visible')

  h.deliver({
    type: WorkerOutType.SubsurfaceRemoved,
    connectionGen: 1,
    subsurface: { surfaceId: CHILD, incarnation: 1, link: 1 },
  })
  await h.flush()
  await send(101, makeShmCommit(64, 64, { surfaceId: CONTROL, commitSeq: 3 }))
  await send(102, makeShmCommit(64, 64, { surfaceId: MARKER, commitSeq: 2 }))

  expect(h.errors).toEqual([])
  expect(proof.read().roots).toBe(2)
  expect(views.registered(WINDOW_ID, views.mountOf(WINDOW_ID)!)).toBe(MAIN_OUTPUT)
  expect(views.registered(SECOND_WINDOW, views.mountOf(SECOND_WINDOW)!)).toBe(secondary.dest.id)

  mainDoc.visibilityState = 'visible'
  await send(103, makeShmCommit(64, 64, { surfaceId: CONTROL, commitSeq: 4 }))
  await send(104, makeShmCommit(64, 64, { surfaceId: MARKER, commitSeq: 3 }))

  expect(h.errors).toEqual([])
  expect(proof.read().roots).toBe(2)
  expect(page().hit(views.mountOf(WINDOW_ID)!, 4, 4)).toEqual([CONTROL])
  expect(page().hit(views.mountOf(SECOND_WINDOW)!, 4, 4)).toEqual([MARKER])
})

test('releasing a pressed mouse button outside the root restores crossing eligibility', async () => {
  const { proof, views } = page()
  const { secondary, controlHost } = await openCrossingPair()

  // Case 1: release happens outside the document (no doc pointerup), then move back with buttons === 0.
  pressAndLeave(controlHost)
  expect(await proof.move('B')).toBe(false)

  controlHost.dispatchEvent(new FakeEvent('pointermove', { clientX: 5, clientY: 5, buttons: 0 }))
  expect(await proof.move('B')).toBe(true)
  expect(views.registered(SECOND_WINDOW, views.mountOf(SECOND_WINDOW)!)).toBe(secondary.dest.id)

  // Case 2: release happens on the desktop body outside the root; crossing is immediately eligible.
  pressAndLeave(controlHost)
  expect(await proof.move('A')).toBe(false)

  controlHost.ownerDocument.body.dispatchEvent(
    new FakeEvent('pointerup', { clientX: 80, clientY: 80, buttons: 0 }),
  )
  expect(await proof.move('A')).toBe(true)
  expect(views.registered(SECOND_WINDOW, views.mountOf(SECOND_WINDOW)!)).toBe(MAIN_OUTPUT)
})
