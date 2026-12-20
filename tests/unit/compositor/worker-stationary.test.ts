import { afterEach, expect, test } from 'bun:test'
import {
  InterfaceName,
  WlDisplayError,
  WlOutputTransform,
  WlShmFormat,
  WlShmPoolRequest,
  WlSurfaceRequest,
  WorkerInType,
  WorkerOutType,
  WpViewporterRequest,
  WpViewportRequest,
  XdgToplevelRequest,
} from '../../../src/compositor/index'
import { StationaryPhase, type StationaryProbe } from '../../../src/compositor/worker-protocol'
import { bindWaylandGlobal, encodeWaylandReq } from '../../wayland-helpers'
import {
  ackConfigure,
  CLIENT,
  commit,
  destroyBuffer,
  draw,
  Id,
  makeSubsurface,
  openOther,
  openPopup,
  openWindow,
  setScale,
  setTransform,
  setup,
  setupDrawn,
  SMALL,
  surface,
  WIDE,
} from './worker-client'
import { commitOrder, createReadGate, type ReadGate } from './worker-harness'

const XRGB = 41
const VIEWPORTER = 42
const VIEWPORT = 43
const SECOND_CLIENT = 2
const BYTES_PER_PIXEL = 4
const fullBytes = WIDE * WIDE * BYTES_PER_PIXEL

const xrgb = (id = XRGB, size = WIDE) =>
  encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    0,
    size,
    size,
    WIDE * BYTES_PER_PIXEL,
    WlShmFormat.Xrgb8888,
  ])

const sameSizeViewport = [
  bindWaylandGlobal(8, InterfaceName.WpViewporter, 1, VIEWPORTER),
  encodeWaylandReq(VIEWPORTER, InterfaceName.WpViewporter, WpViewporterRequest.GetViewport, [
    VIEWPORT,
    Id.Parent,
  ]),
  encodeWaylandReq(VIEWPORT, InterfaceName.WpViewport, WpViewportRequest.SetDestination, [
    WIDE,
    WIDE,
  ]),
]

let gate: ReadGate
afterEach(() => gate.dispose())

function start(graphicsEligible = false): void {
  gate = createReadGate(undefined, { stationary: true, webGpuCapable: false })
  gate.connect(CLIENT, graphicsEligible)
}

function probes(): StationaryProbe[] {
  return gate.emitted.filter((event) => event.type === WorkerOutType.StationaryProbe)
}

function rejected(): boolean {
  return gate.emitted.some((event) => event.type === WorkerOutType.Error)
}

async function refuse(requests: readonly Uint8Array[]): Promise<void> {
  const before = commitOrder(gate.emitted)
  const reads = gate.reads.slice()
  const result = await gate.fail(CLIENT, requests)
  expect(result.code).toBe(WlDisplayError.Implementation)
  expect(rejected()).toBe(true)
  expect(gate.emitted.at(-1)?.type).toBe(WorkerOutType.ClientDisconnected)
  expect(commitOrder(gate.emitted)).toEqual(before)
  expect(gate.reads).toEqual(reads)
}

test('the dedicated worker requires graphics disabled at launch', () => {
  gate = createReadGate(undefined, { stationary: true })
  expect(gate.emitted.map(({ type }) => type)).toEqual([WorkerOutType.Error])
})

test('a scale change closes the marked session', async () => {
  start()
  await gate.send(CLIENT, setup)
  gate.session.handleMessage({ type: WorkerInType.OutputUpdate, output: { scale: 2 } })
  expect(rejected()).toBe(true)
  expect(gate.emitted.at(-1)?.type).toBe(WorkerOutType.ClientDisconnected)
})

test('a graphics-eligible peer cannot opt in by sending SHM', async () => {
  start(true)
  gate.push(CLIENT, setupDrawn.concat(xrgb(), draw(Id.Parent, XRGB)))
  await gate.waitFor(rejected, 'refusal before the first receive')
  expect(gate.reads).toEqual([])
  expect(probes()).toEqual([])
})

for (const disconnected of [false, true]) {
  test(`a second peer cannot share or inherit the socket grant (disconnected=${disconnected})`, async () => {
    start()
    await gate.send(CLIENT, setup)
    if (disconnected) await gate.disconnect(CLIENT)
    gate.connect(SECOND_CLIENT, false)
    await gate.waitFor(rejected, 'refusal of a second peer')
    expect(probes()).toEqual([])
  })
}

test('default sessions retain multiple peers, viewport, transforms and alpha without probes', async () => {
  gate = createReadGate()
  for (const client of [CLIENT, SECOND_CLIENT]) {
    gate.connect(client)
    await gate.send(
      client,
      setupDrawn.concat(
        sameSizeViewport,
        setTransform(Id.Parent, WlOutputTransform.V180),
        draw(Id.Parent, Id.WideBuffer),
      ),
    )
  }
  await gate.waitFor(() => commitOrder(gate.emitted).length === 2, 'both peers')
  expect(rejected()).toBe(false)
  expect(probes()).toEqual([])
})

test('a flip is refused even with equal logical and buffer dimensions', async () => {
  start()
  await refuse(
    setupDrawn.concat(
      xrgb(),
      setTransform(Id.Parent, WlOutputTransform.Flipped),
      draw(Id.Parent, XRGB),
    ),
  )
})

test('an empty commit cannot change scale', async () => {
  start()
  await refuse(setupDrawn.concat(setScale(Id.Parent, 2), commit(Id.Parent)))
})

test('an identity-size viewport is refused before reading', async () => {
  start()
  await refuse(setupDrawn.concat(xrgb(), sameSizeViewport, draw(Id.Parent, XRGB)))
})

test('an attached alpha buffer invalidates the entire synchronized update', async () => {
  start()
  await refuse(
    setupDrawn.concat(
      xrgb(),
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      draw(Id.Child, Id.SmallBuffer),
      draw(Id.Parent, XRGB),
    ),
  )
  expect(probes()).toEqual([])
})

test('the same surface cannot silently resize after its first frame', async () => {
  start()
  await gate.send(CLIENT, setupDrawn.concat(xrgb(), draw(Id.Parent, XRGB)))
  await gate.waitFor(() => commitOrder(gate.emitted).length === 1, 'first frame')
  const smaller = 45
  await refuse([xrgb(smaller, SMALL)].concat(draw(Id.Parent, smaller)))
})

async function mapParent(): Promise<void> {
  start()
  await gate.send(CLIENT, setup.concat(xrgb(), openWindow))
  await ackConfigure(gate, Id.ParentXdg)
  await gate.send(CLIENT, draw(Id.Parent, XRGB))
  await gate.waitFor(() => commitOrder(gate.emitted).length === 2, 'parent frame')
}

test('a popup cannot emit a registration or placement request', async () => {
  await mapParent()
  await refuse(openPopup)
  expect(
    gate.emitted.some(
      (event) =>
        event.type === WorkerOutType.PopupRegistered ||
        event.type === WorkerOutType.PopupPlacementRequested,
    ),
  ).toBe(false)
})

test('two windows can register, but cannot become a transient family', async () => {
  await mapParent()
  await gate.send(CLIENT, openOther)
  await gate.waitFor(() => commitOrder(gate.emitted).length === 3, 'second window')
  expect(
    gate.emitted.filter((event) => event.type === WorkerOutType.ToplevelRegistered),
  ).toHaveLength(2)
  await refuse([
    encodeWaylandReq(Id.OtherRole, InterfaceName.XdgToplevel, XdgToplevelRequest.SetParent, [
      Id.ParentRole,
    ]),
  ])
  expect(gate.emitted.some((event) => event.type === WorkerOutType.ToplevelUpdated)).toBe(false)
})

test('a synchronized update reads only the new child and keeps the parent pixels', async () => {
  await mapParent()
  const childBuffer = 46
  await gate.send(
    CLIENT,
    [xrgb(childBuffer, SMALL), makeSubsurface(Id.ChildSub, Id.Child, Id.Parent)].concat(
      draw(Id.Child, childBuffer),
      destroyBuffer(childBuffer),
      commit(Id.Parent),
    ),
  )
  await gate.waitFor(
    () => probes().filter((p) => p.phase === StationaryPhase.Done).length === 3,
    'group completion',
  )
  const group = gate.emitted.find((event) => event.type === WorkerOutType.SurfaceTreeCommit)!
  expect(group.updates.map((p) => [p.surfaceId, p.pixels?.byteLength ?? 0])).toEqual([
    [Id.Parent, 0],
    [Id.Child, SMALL * SMALL * BYTES_PER_PIXEL],
  ])
  const trace = probes().filter((p) => p.updateId === group.commitId)
  expect(trace.map((p) => [p.phase, p.surfaces.map((item) => item.surfaceId)])).toEqual([
    [StationaryPhase.Read, [Id.Parent, Id.Child]],
    [StationaryPhase.Pixels, [Id.Child]],
    [StationaryPhase.Pass, [Id.Parent, Id.Child]],
    [StationaryPhase.Done, []],
  ])
})

test('probes distinguish read-ahead, refresh reads, transfers, and page acknowledgements', async () => {
  start()
  gate.holdCommits()
  await gate.send(CLIENT, setupDrawn.concat(xrgb(), draw(Id.Parent, XRGB)))
  await gate.waitFor(() => commitOrder(gate.emitted).length === 1, 'first update')
  const next = [
    surface(Id.Parent, WlSurfaceRequest.Attach, [XRGB, 0, 0]),
    surface(Id.Parent, WlSurfaceRequest.DamageBuffer, [0, 0, 1, 1]),
    commit(Id.Parent),
    destroyBuffer(XRGB),
  ]
  await gate.send(CLIENT, next)
  await gate.waitFor(
    () => probes().filter((event) => event.phase === StationaryPhase.Pixels).length === 2,
    'second read',
  )
  expect(commitOrder(gate.emitted)).toHaveLength(1)
  const [read] = probes()
  gate.session.handleMessage({ ...read!.surfaces[0]!, type: WorkerInType.SurfaceFullRefresh })
  gate.finishCommits()
  await gate.waitFor(() => commitOrder(gate.emitted).length === 2, 'second update')
  gate.finishCommits()
  expect(probes().map(({ phase, updateId, bytes }) => [phase, updateId, bytes])).toEqual([
    [StationaryPhase.Read, 1, 0],
    [StationaryPhase.Pixels, 1, fullBytes],
    [StationaryPhase.Pass, 1, fullBytes],
    [StationaryPhase.Read, 2, 0],
    [StationaryPhase.Pixels, 2, BYTES_PER_PIXEL],
    [StationaryPhase.Done, 1, 0],
    [StationaryPhase.Pixels, 2, fullBytes],
    [StationaryPhase.Pass, 2, fullBytes],
    [StationaryPhase.Done, 2, 0],
  ])
})
