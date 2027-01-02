import type { ModifierMasks } from '../wm'
import { NO_CONFIGURE, type ConfigureSerial } from '../wm/core'
import { dropSurfaceContent, endHold, endReplacedHolds, waitingStates } from './content-updates'
import { ObjectIdRange, ObjectRegistry, type ProtocolObject } from './objects'
import type {
  ClientTransport,
  CompositorQuotas,
  CompositorSink,
  GpuPeer,
  OutputConfig,
  PopupPlacement,
  TextInputCommitPayload,
} from './ports'
import {
  InterfaceName,
  WlCallbackEvent,
  WlDisplayError,
  WlDisplayEvent,
  WlDisplayRequest,
  WlOutputEvent,
  WlPointerButtonState,
  WlPointerEvent,
  WlKeyboardEvent,
  WlKeyboardKeyState,
  WlKeyboardKeymapFormat,
  WlRegistryEvent,
  WlSeatEvent,
  WlShmEvent,
  WlShmFormat,
  WlTouchEvent,
  WlBufferEvent,
  WaffleWebgpuSurfaceV1Event,
  WpFractionalScaleV1Event,
  XdgPopupEvent,
  XdgSurfaceEvent,
  XdgToplevelEvent,
  XdgToplevelState as XdgToplevelStateFlag,
  XdgWmBaseEvent,
  WlDataDeviceEvent,
  WlDataOfferEvent,
  WlDataSourceEvent,
  ZxdgToplevelDecorationV1Event,
} from './protocol/enums'
import { PROTOCOL_INTERFACES } from './protocol/tables'
import {
  createInputFocusState,
  DEFAULT_SEAT_CAPABILITIES,
  encodeFractionalScale,
  encodeIntegerOutputScale,
  formatOutputModeArgs,
  NO_MODIFIERS,
  OUTPUT_DEFAULTS,
  recordInputSerial,
  type BoundOutput,
  type BoundSeat,
  type DataDeviceState,
  type DataOfferState,
  type DataSourceState,
  type InputFocusState,
} from './seat-output'
import { PointerConstraints, type RelativeMotion, type SurfacePoint } from './pointer-constraints'
import type { ServedKeymap } from './served-keymap'
import { ShmManager } from './shm'
import type { BufferHold, SurfaceState } from './surface'
import { surfaceKey } from './surface-turns'
import { WebGpuManager } from './webgpu'
import {
  encodeMessage,
  floatToFixed,
  InboundQueue,
  ProtocolError,
  type DecodedArg,
  type EncodeArg,
} from './wire'
import {
  sameToplevelConfigure,
  snapshotToplevel,
  windowOf,
  type ToplevelConfigureSpec,
  type XdgPopupState,
  type XdgSurfaceState,
  type XdgToplevelState,
  type XdgWmBaseState,
} from './xdg'
import { dispatchCoreRequest } from './handlers-core'
import { dispatchShellRequest } from './handlers-shell'
import {
  reportNoTextField,
  sendTextInputCommit,
  sendTextInputEnter,
  sendTextInputLeave,
  type TextInputState,
} from './text-input'

const KEY_REPEAT_RATE_HZ = 25
const KEY_REPEAT_DELAY_MS = 400

export interface GlobalSpec {
  readonly name: number
  readonly iface: string
  readonly version: number
}

export interface ConnectionContext {
  readonly connectionGen: number
  readonly quotas: CompositorQuotas
  readonly sink: CompositorSink
  readonly globals: readonly GlobalSpec[]
  readonly outputConfig: OutputConfig
  readonly keymap?: ServedKeymap | null
  readonly resolveConnection?: (connectionGen: number) => WaylandConnection | undefined
  /** The client has no surface with the keyboard any more. */
  readonly onKeyboardLeft?: () => void
  /** Hears of each data device that the client makes, before its next request. */
  readonly onDataDevice?: (device: DataDeviceState) => void
  readonly gpuPeer?: GpuPeer
  readonly nextSerial: () => number
  readonly nextIncarnation: () => number
}

interface EnterPing {
  readonly serial: number
  /** Its pong says that the client has handled the keyboard enter as well. */
  readonly last: boolean
}

export class WaylandConnection {
  readonly connectionGen: number
  readonly quotas: CompositorQuotas
  readonly sink: CompositorSink
  readonly globals: readonly GlobalSpec[]
  readonly objects: ObjectRegistry
  readonly shm: ShmManager
  readonly webGpu: WebGpuManager
  readonly surfaces = new Map<number, SurfaceState>()
  readonly xdgSurfacesBySurface = new Map<number, XdgSurfaceState>()
  readonly popupStack: XdgPopupState[] = []
  readonly outputs = new Map<number, BoundOutput>()
  readonly seats = new Map<number, BoundSeat>()
  readonly dataDevices = new Map<number, DataDeviceState>()
  readonly textInputs = new Map<number, TextInputState>()
  readonly focus: InputFocusState = createInputFocusState()
  readonly pointerConstraints: PointerConstraints
  readonly nextSerial: () => number
  readonly nextIncarnation: () => number
  #keymap: ServedKeymap | null
  readonly #resolveConnection?: (connectionGen: number) => WaylandConnection | undefined
  readonly #onKeyboardLeft?: () => void
  readonly #onDataDevice?: (device: DataDeviceState) => void
  #activeSelectionSource: DataSourceState | null = null
  #outputConfig: OutputConfig

  readonly #transport: ClientTransport
  readonly #inbound: InboundQueue
  #outboundBytes = 0
  #lastFrameMs = 0
  /** The ping that the client has yet to answer since the last keyboard enter. */
  #enterPing: EnterPing | null = null
  #keyboardFocusGen = 0
  #keyboardSurfaceIncarnation: number | null = null
  #dead = false

  constructor(transport: ClientTransport, ctx: ConnectionContext) {
    this.connectionGen = ctx.connectionGen
    this.quotas = ctx.quotas
    this.sink = ctx.sink
    this.globals = ctx.globals
    this.#outputConfig = ctx.outputConfig
    this.#keymap = ctx.keymap ?? null
    this.#resolveConnection = ctx.resolveConnection
    this.#onKeyboardLeft = ctx.onKeyboardLeft
    this.#onDataDevice = ctx.onDataDevice
    this.nextSerial = ctx.nextSerial
    this.nextIncarnation = ctx.nextIncarnation
    this.#transport = transport
    this.#inbound = new InboundQueue(
      ctx.quotas.maxInboundBytes,
      ctx.quotas.maxInboundFds,
      ctx.quotas.maxMessageBytes,
    )
    this.objects = new ObjectRegistry(ctx.quotas.maxObjectsPerClient)
    this.objects.registerClient(
      ObjectIdRange.DisplayId,
      InterfaceName.WlDisplay,
      1,
      null,
      ObjectIdRange.DisplayId,
    )
    const sendBufferRelease = (bufferId: number) => {
      if (!this.#dead && this.objects.get(bufferId))
        this.sendEvent(bufferId, InterfaceName.WlBuffer, WlBufferEvent.Release)
    }
    this.shm = new ShmManager(ctx.quotas.maxShmPoolsPerClient, {
      closeFd: (handle) => this.sink.closeFd(handle),
      sendBufferRelease,
    })
    this.pointerConstraints = new PointerConstraints(this)
    this.webGpu = new WebGpuManager(ctx.quotas.maxWebGpuBindingsPerClient, {
      bindSurface: (surfaceId, surfaceIncarnation, bindingKey, resizeGeneration) => {
        if (!ctx.gpuPeer || !this.sink.onWebGpuBind) return false
        this.sink.onWebGpuBind({
          connectionGen: this.connectionGen,
          peer: ctx.gpuPeer,
          surfaceId,
          surfaceIncarnation,
          bindingKey,
          resizeGeneration,
        })
        return true
      },
      unbindSurface: (bindingKey, resizeGeneration) => {
        this.sink.onWebGpuUnbind?.(this.connectionGen, bindingKey, resizeGeneration)
      },
      bound: (id, bindingId, generation) => this.sendWebGpuBound(id, bindingId, generation),
      retire: (callbacks, time) => this.retireCallbacks(callbacks, time),
      abandonTicket: (bindingKey, resizeGeneration, ticket) => {
        this.sink.onWebGpuAbandonTicket?.(this.connectionGen, bindingKey, resizeGeneration, ticket)
      },
      sendBufferRelease,
      waitingStates,
      sendRevoked: (objectId, reason) => {
        if (!this.#dead && this.objects.get(objectId)) {
          this.sendEvent(
            objectId,
            InterfaceName.WaffleWebgpuSurfaceV1,
            WaffleWebgpuSurfaceV1Event.Revoked,
            [reason],
          )
        }
      },
    })
  }

  get dead(): boolean {
    return this.#dead
  }

  get keyboardFocusGen(): number {
    return this.#keyboardFocusGen
  }

  get keyboardSurfaceIncarnation(): number | null {
    return this.#keyboardSurfaceIncarnation
  }

  get pendingInboundBytes(): number {
    return this.#inbound.byteLength
  }

  get activeSelectionSource(): DataSourceState | null {
    return this.#activeSelectionSource
  }

  setActiveSelectionSource(source: DataSourceState | null): void {
    this.#activeSelectionSource = source
  }

  get outputConfig(): OutputConfig {
    return this.#outputConfig
  }

  /** Keeps the client's hands off the pixels until `endRead`, also if the hold ends before. */
  beginRead({ buffer }: BufferHold): void {
    this.shm.acquireBuffer(buffer)
  }

  endRead(hold: BufferHold): void {
    this.shm.releaseBuffer(hold.buffer)
    endHold(this, hold)
  }

  /**
   * Ends what the page knows under the surface's name, and gives it another for what the client
   * shows with it next. Commits still on their way then cannot draw in the next window.
   */
  retireSurface(surface: SurfaceState): void {
    const { incarnation } = surface
    surface.incarnation = this.nextIncarnation()
    endReplacedHolds(this, surface)
    this.sink.onSurfaceRetired?.(this.connectionGen, surface.id, incarnation)
  }

  /** A surface with an `xdg_surface` can be nothing but a window or popup. */
  requireNoXdgSurface(surface: SurfaceState, callerId: number, code: number): void {
    if (!this.xdgSurfacesBySurface.has(surface.id)) return
    throw new ProtocolError(callerId, code, `surface ${surface.id} has an xdg_surface`)
  }

  getToplevel(toplevelId: number): XdgToplevelState | undefined {
    const obj = this.objects.get(toplevelId)
    if (!obj || obj.iface !== InterfaceName.XdgToplevel) return undefined
    return obj.data as XdgToplevelState
  }

  updateOutputConfig(config: OutputConfig): void {
    const prevScale120 = encodeFractionalScale(this.#outputConfig.scale)
    this.#outputConfig = config
    for (const output of this.outputs.values()) {
      this.sendOutputInfo(output)
    }
    const nextScale120 = encodeFractionalScale(config.scale)
    if (nextScale120 === prevScale120) return
    for (const surface of this.surfaces.values()) {
      if (surface.destroyed || surface.fractionalScaleId === null) continue
      this.sendEvent(
        surface.fractionalScaleId,
        InterfaceName.WpFractionalScaleV1,
        WpFractionalScaleV1Event.PreferredScale,
        [nextScale120],
      )
    }
  }

  feed(bytes: Uint8Array, fds: readonly number[] = []): void {
    if (this.#dead) {
      for (const fd of fds) this.sink.closeFd(fd)
      return
    }
    if (!this.#inbound.push(bytes, fds)) {
      for (const fd of fds) this.sink.closeFd(fd)
      this.failProtocol(
        new ProtocolError(
          ObjectIdRange.DisplayId,
          WlDisplayError.NoMemory,
          'inbound buffer or fd quota exceeded',
        ),
      )
    }
  }

  // A round trip must include the bind reply. Destructors and other windows
  // can still make progress while the page is attaching the canvas.
  #dispatchableHeader() {
    const header = this.#inbound.peekHeader()
    if (
      header?.objectId === ObjectIdRange.DisplayId &&
      header.opcode === WlDisplayRequest.Sync &&
      this.webGpu.bindingPending
    )
      return null
    return header
  }

  hasPendingMessage(): boolean {
    if (this.#dead) return false
    const header = this.#dispatchableHeader()
    if (!header) return false
    return this.#inbound.hasMessage(header.size)
  }

  dispatchBatch(maxMessages: number = this.quotas.maxMessagesPerTurn): number {
    let processed = 0
    while (!this.#dead && processed < maxMessages) {
      const header = this.#dispatchableHeader()
      if (!header) break
      try {
        this.#inbound.validateHeader(header)
        if (!this.#inbound.hasMessage(header.size)) break
        this.#dispatchOne(header.objectId, header.opcode, header.size)
        processed++
      } catch (err) {
        this.#handleError(err)
        break
      }
    }
    return processed
  }

  sendEvent(
    objectId: number,
    iface: string,
    opcode: number,
    args: readonly EncodeArg[] = [],
    onSettled?: () => void,
  ): void {
    if (this.#dead) {
      onSettled?.()
      return
    }
    const ifaceSpec = PROTOCOL_INTERFACES[iface]
    const msgSpec = ifaceSpec?.events[opcode]
    if (!msgSpec) {
      onSettled?.()
      throw new Error(`unknown event ${iface}#${opcode}`)
    }
    const { bytes, fds } = encodeMessage(objectId, opcode, msgSpec, args)
    if (this.#outboundBytes + bytes.byteLength > this.quotas.maxOutboundBytes) {
      onSettled?.()
      this.dispose()
      return
    }
    this.#outboundBytes += bytes.byteLength
    try {
      const result = this.#transport.send(bytes, fds.length > 0 ? fds : undefined)
      if (result instanceof Promise) {
        void result.then(
          () => {
            this.#outboundBytes = Math.max(0, this.#outboundBytes - bytes.byteLength)
            onSettled?.()
          },
          () => {
            onSettled?.()
            this.dispose()
          },
        )
      } else {
        this.#outboundBytes = Math.max(0, this.#outboundBytes - bytes.byteLength)
        onSettled?.()
      }
    } catch {
      onSettled?.()
      this.dispose()
    }
  }

  destroyClientObject(id: number): ProtocolObject | undefined {
    const obj = this.objects.destroy(id)
    if (obj && this.objects.isClientId(id)) {
      this.sendEvent(ObjectIdRange.DisplayId, InterfaceName.WlDisplay, WlDisplayEvent.DeleteId, [
        id,
      ])
    }
    return obj
  }

  sendWebGpuBound(objectId: number, bindingId: number, resizeGeneration: number): void {
    this.sendEvent(
      objectId,
      InterfaceName.WaffleWebgpuSurfaceV1,
      WaffleWebgpuSurfaceV1Event.Bound,
      [bindingId, resizeGeneration],
    )
  }

  sendRegistryGlobals(registryId: number): void {
    for (const global of this.globals) {
      this.sendEvent(registryId, InterfaceName.WlRegistry, WlRegistryEvent.Global, [
        global.name,
        global.iface,
        global.version,
      ])
    }
  }

  sendShmFormats(shmId: number): void {
    this.sendEvent(shmId, InterfaceName.WlShm, WlShmEvent.Format, [WlShmFormat.Argb8888])
    this.sendEvent(shmId, InterfaceName.WlShm, WlShmEvent.Format, [WlShmFormat.Xrgb8888])
  }

  sendOutputInfo(output: BoundOutput): void {
    const cfg = this.outputConfig
    this.sendEvent(output.id, InterfaceName.WlOutput, WlOutputEvent.Geometry, [
      0,
      0,
      OUTPUT_DEFAULTS.PhysicalWidthMm,
      OUTPUT_DEFAULTS.PhysicalHeightMm,
      OUTPUT_DEFAULTS.Subpixel,
      OUTPUT_DEFAULTS.Make,
      OUTPUT_DEFAULTS.Model,
      OUTPUT_DEFAULTS.Transform,
    ])
    this.sendEvent(output.id, InterfaceName.WlOutput, WlOutputEvent.Mode, formatOutputModeArgs(cfg))
    if (output.version >= 2) {
      this.sendEvent(output.id, InterfaceName.WlOutput, WlOutputEvent.Scale, [
        encodeIntegerOutputScale(cfg.scale),
      ])
    }
    if (output.version >= 4) {
      this.sendEvent(output.id, InterfaceName.WlOutput, WlOutputEvent.Name, [cfg.name])
      this.sendEvent(output.id, InterfaceName.WlOutput, WlOutputEvent.Description, [
        cfg.description,
      ])
    }
    if (output.version >= 2) {
      this.sendEvent(output.id, InterfaceName.WlOutput, WlOutputEvent.Done, [])
    }
  }

  sendSeatInfo(seat: BoundSeat): void {
    this.sendEvent(seat.id, InterfaceName.WlSeat, WlSeatEvent.Capabilities, [
      DEFAULT_SEAT_CAPABILITIES,
    ])
    if (seat.version >= 2) {
      this.sendEvent(seat.id, InterfaceName.WlSeat, WlSeatEvent.Name, ['seat0'])
    }
  }

  sendToplevelConfigure(
    toplevel: XdgToplevelState,
    width: number,
    height: number,
    states: readonly number[],
    wmSerial: ConfigureSerial,
  ): number {
    const statesBytes = new Uint8Array(states.length * 4)
    const view = new DataView(statesBytes.buffer)
    for (let i = 0; i < states.length; i++) {
      view.setUint32(i * 4, states[i]!, true)
    }
    toplevel.lastSentConfigure = { width, height, states: states.slice(), force: false, wmSerial }
    toplevel.coalescedConfigure = null
    this.sendEvent(toplevel.id, InterfaceName.XdgToplevel, XdgToplevelEvent.Configure, [
      width,
      height,
      statesBytes,
    ])
    const serial = this.nextSerial()
    toplevel.xdgSurface.pendingConfigures.push({
      serial,
      width,
      height,
      wmSerial,
      popupGeometry: null,
    })
    this.sendEvent(toplevel.xdgSurface.id, InterfaceName.XdgSurface, XdgSurfaceEvent.Configure, [
      serial,
    ])
    return serial
  }

  requestToplevelConfigure(toplevel: XdgToplevelState, next: ToplevelConfigureSpec): number | null {
    if (this.#dead || toplevel.destroyed || toplevel.xdgSurface.destroyed) return null
    if (!toplevel.xdgSurface.initialConfigureSent) return null
    const { width, height, states, force, wmSerial } = next
    // Maximize and fullscreen transitions bypass resize coalescing once the initial handshake
    // is acknowledged, superseding any older queued geometry regardless of ack ordering.
    if (
      toplevel.xdgSurface.initialAcked &&
      hasMaximizeOrFullscreenTransition(toplevel.lastSentConfigure, next)
    ) {
      return this.sendToplevelConfigure(toplevel, width, height, states, wmSerial)
    }
    if (toplevel.xdgSurface.pendingConfigures.length > 0) {
      // A later layout configure must not erase a pending state reply.
      const forced = force || (toplevel.coalescedConfigure?.force ?? false)
      toplevel.coalescedConfigure = { ...next, force: forced }
      return null
    }
    // Sent even when it repeats the last configure: the client may have resized itself since.
    return this.sendToplevelConfigure(toplevel, width, height, states, wmSerial)
  }

  flushCoalescedToplevelConfigure(toplevel: XdgToplevelState): number | null {
    if (this.#dead || toplevel.destroyed || toplevel.xdgSurface.destroyed) return null
    if (toplevel.xdgSurface.pendingConfigures.length > 0) return null
    const pending = toplevel.coalescedConfigure
    if (!pending) return null
    toplevel.coalescedConfigure = null
    const { width, height, states, wmSerial } = pending
    if (!pending.force && sameToplevelConfigure(toplevel.lastSentConfigure, pending)) {
      // The client acknowledged this very configure under an older serial.
      toplevel.xdgSurface.accepted = wmSerial
      return null
    }
    return this.sendToplevelConfigure(toplevel, width, height, states, wmSerial)
  }

  /** Takes a window off the page. The windows that it is the parent of go to its own parent. */
  toplevelUnmapped(toplevel: XdgToplevelState): void {
    const parent = toplevel.parent
    toplevel.parent = null
    for (const { toplevel: child } of this.xdgSurfacesBySurface.values()) {
      if (child?.parent !== toplevel) continue
      child.parent = parent
      this.sink.onToplevelUpdated?.(snapshotToplevel(this.connectionGen, child))
    }
    this.sink.onToplevelUnmapped?.(this.connectionGen, toplevel.id)
  }

  sendToplevelClose(toplevel: XdgToplevelState): void {
    if (toplevel.destroyed) return
    this.sendEvent(toplevel.id, InterfaceName.XdgToplevel, XdgToplevelEvent.Close, [])
  }

  /** Asks for the place of a popup that opens, or whose client wants it elsewhere. */
  requestPopupPlacement(popup: XdgPopupState): void {
    const { rules, repositionToken } = popup
    popup.repositionToken = null
    const { id, incarnation } = windowOf(popup).surface
    this.sink.onPopupPlacementRequested?.(
      {
        connectionGen: this.connectionGen,
        popupId: popup.id,
        popupIncarnation: popup.incarnation,
        rules,
        token: repositionToken,
      },
      surfaceKey(this.connectionGen, id, incarnation),
    )
  }

  /** Tells the client where its popup goes, after the token of the request that moves it there. */
  popupPlaced({ popupId, popupIncarnation, geometry, token }: PopupPlacement): void {
    const popup = this.popupStack.find(({ id }) => id === popupId)
    if (!popup || this.#dead || popup.incarnation !== popupIncarnation) return
    if (token !== null) {
      this.sendEvent(popup.id, InterfaceName.XdgPopup, XdgPopupEvent.Repositioned, [token])
    }
    const { x, y, width, height } = geometry
    this.sendEvent(popup.id, InterfaceName.XdgPopup, XdgPopupEvent.Configure, [x, y, width, height])
    const serial = this.nextSerial()
    popup.xdgSurface.pendingConfigures.push({
      serial,
      width,
      height,
      wmSerial: NO_CONFIGURE,
      popupGeometry: geometry,
    })
    this.sendEvent(popup.xdgSurface.id, InterfaceName.XdgSurface, XdgSurfaceEvent.Configure, [
      serial,
    ])
  }

  sendDecorationConfigure(decorationId: number, mode: number): void {
    this.sendEvent(
      decorationId,
      InterfaceName.ZxdgToplevelDecorationV1,
      ZxdgToplevelDecorationV1Event.Configure,
      [mode],
    )
  }

  /** The user is done with a menu. It goes with everything that opened on top of it. */
  dismissGrabbedPopups(surfaceId: number): void {
    const popup = this.xdgSurfacesBySurface.get(surfaceId)?.popup
    if (popup?.grabbed) this.dismissPopup(popup)
  }

  /** Takes a popup off the screen, along with those above it. */
  dismissPopup(popup: XdgPopupState): void {
    const at = this.popupStack.indexOf(popup)
    if (at >= 0) this.#dismissAll(this.popupStack.slice(at))
  }

  /** The same for all that opened from a window or popup that is about to go. */
  dismissPopupsOn(parent: XdgSurfaceState): void {
    const going = new Set([parent])
    const popups: XdgPopupState[] = []
    for (const popup of this.popupStack) {
      if (!going.has(popup.parent)) continue
      going.add(popup.xdgSurface)
      popups.push(popup)
    }
    this.#dismissAll(popups)
  }

  /** The last one goes first: the client has to destroy them in that order too. */
  #dismissAll(popups: readonly XdgPopupState[]): void {
    for (const popup of popups.toReversed()) {
      this.popupStack.splice(this.popupStack.lastIndexOf(popup), 1)
      popup.grabbed = false
      popup.dismissed = true
      this.sendEvent(popup.id, InterfaceName.XdgPopup, XdgPopupEvent.PopupDone, [])
      this.popupClosed(popup)
    }
  }

  /** Takes a popup off the page, if it is there. */
  popupClosed({ id, xdgSurface }: XdgPopupState): void {
    if (!xdgSurface.initialConfigureSent) return
    this.sink.onPopupUnmapped?.(this.connectionGen, id)
    this.retireSurface(xdgSurface.surface)
  }

  sendPing(wmBase: XdgWmBaseState): number {
    const serial = this.nextSerial()
    wmBase.pendingPings.add(serial)
    this.sendEvent(wmBase.id, InterfaceName.XdgWmBase, XdgWmBaseEvent.Ping, [serial])
    return serial
  }

  receivePong(wmBase: XdgWmBaseState, serial: number): void {
    const ping = this.#enterPing
    if (!wmBase.pendingPings.delete(serial) || serial !== ping?.serial) return
    if (!ping.last) {
      this.#enterPing = { serial: this.sendPing(wmBase), last: true }
      return
    }
    this.#enterPing = null
    reportNoTextField(this)
  }

  /**
   * A client turns its text input on when it handles the enter, and says nothing when no text field
   * has the focus, so it is pinged to see when it is done. GTK answers a ping as it reads it, with
   * the focus still in a queue of its own, and only reads again once that queue is empty. So the
   * pong that counts is the one to a second ping, sent after the first pong.
   */
  #askForTextField(surfaceId: number): void {
    this.#enterPing = null
    if (this.textInputs.size === 0) {
      reportNoTextField(this)
      return
    }
    const wmBase = this.xdgSurfacesBySurface.get(surfaceId)?.wmBase
    if (wmBase) this.#enterPing = { serial: this.sendPing(wmBase), last: false }
  }

  tickFrame(timestampMs: number): number {
    if (this.#dead) return 0
    let delivered = 0
    for (const surface of this.surfaces.values()) {
      if (surface.destroyed || surface.committedFrameCallbacks.length === 0) continue
      const callbacks = surface.committedFrameCallbacks
      surface.committedFrameCallbacks = []
      delivered += this.retireCallbacks(callbacks, timestampMs)
    }
    return delivered
  }

  /** Ends frame callbacks. Those without a time get no `done`: nothing will show their frame. */
  retireCallbacks(callbacks: readonly number[], timestampMs?: number): number {
    // Revocations use the worker clock. Page frame timestamps can arrive out of order.
    if (callbacks.length && timestampMs !== undefined)
      this.#lastFrameMs = Math.max(this.#lastFrameMs, timestampMs)
    let count = 0
    for (const cbId of callbacks) {
      if (this.#dead || !this.objects.get(cbId)) continue
      if (timestampMs !== undefined)
        this.sendEvent(cbId, InterfaceName.WlCallback, WlCallbackEvent.Done, [
          this.#lastFrameMs >>> 0,
        ])
      this.destroyClientObject(cbId)
      count++
    }
    return count
  }

  /** Ends the surface's focus while its id may still be used in events. */
  dropFocus(surfaceId: number): void {
    if (this.focus.pointerSurfaceId === surfaceId) {
      this.focus.buttons.clear()
      this.focus.pointerSurfaceId = null
      this.focus.pointerEnterSerial = null
    }
    if (this.focus.keyboardSurfaceId === surfaceId) this.#endKeyboardFocus(surfaceId)
  }

  #endKeyboardFocus(surfaceId: number): void {
    this.focus.keyboardSurfaceId = null
    this.focus.keyboardEnterSerial = null
    this.focus.keys.clear()
    this.focus.modifiers = NO_MODIFIERS
    this.#enterPing = null
    this.pointerConstraints.keyboardLeft()
    for (const ti of this.textInputs.values()) sendTextInputLeave(this, ti, surfaceId)
    this.#keyboardFocusGen = 0
    this.#keyboardSurfaceIncarnation = null
    this.#onKeyboardLeft?.()
  }

  sendPointerEnter(surfaceId: number, x: number, y: number): number {
    if (this.focus.pointerSurfaceId !== null && this.focus.pointerSurfaceId !== surfaceId) {
      this.sendPointerLeave(this.focus.pointerSurfaceId)
    }
    const serial = this.nextSerial()
    this.focus.buttons.clear()
    this.focus.pointerSurfaceId = surfaceId
    this.focus.pointerEnterSerial = serial
    recordInputSerial(this.focus, serial)
    for (const seat of this.seats.values()) {
      for (const ptrId of seat.pointers)
        this.#sendPointerEnterTo(ptrId, serial, surfaceId, { x, y })
    }
    this.pointerConstraints.pointerEntered(surfaceId, x, y)
    return serial
  }

  #sendPointerEnterTo(ptrId: number, serial: number, surfaceId: number, at: SurfacePoint): void {
    this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.Enter, [
      serial,
      surfaceId,
      floatToFixed(at.x),
      floatToFixed(at.y),
    ])
    this.#sendPointerFrame(ptrId)
  }

  /** A pointer made over a surface of its client enters it at once, by the serial of the focus. */
  sendPointerInit(pointerId: number): void {
    const { pointerSurfaceId, pointerEnterSerial } = this.focus
    if (pointerSurfaceId === null || pointerEnterSerial === null) return
    const { position } = this.pointerConstraints
    this.#sendPointerEnterTo(pointerId, pointerEnterSerial, pointerSurfaceId, position)
  }

  /**
   * Locks suppress absolute motion; confinement clamps it. Relative motion always flows.
   * A motion that sends nothing ends no frame.
   */
  sendPointerMotion(timeMs: number, x: number, y: number, relative?: RelativeMotion): void {
    if (this.focus.pointerSurfaceId === null) return
    const sentRelative = relative ? this.pointerConstraints.sendRelativeMotion(relative) : false
    const pos = this.pointerConstraints.filterMotion(x, y)
    if (pos || sentRelative) this.#sendMotionFrame(timeMs, pos)
    this.pointerConstraints.motionDelivered()
  }

  #sendMotionFrame(timeMs: number, pos: SurfacePoint | null): void {
    for (const seat of this.seats.values()) {
      for (const ptrId of seat.pointers) this.#sendMotionTo(ptrId, timeMs, pos)
    }
  }

  #sendMotionTo(ptrId: number, timeMs: number, pos: SurfacePoint | null): void {
    if (pos) {
      this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.Motion, [
        timeMs >>> 0,
        floatToFixed(pos.x),
        floatToFixed(pos.y),
      ])
    }
    this.#sendPointerFrame(ptrId)
  }

  sendPointerButton(
    timeMs: number,
    button: number,
    state: number,
    pressId?: number,
  ): number | null {
    if (this.focus.pointerSurfaceId === null) return null
    if (state === WlPointerButtonState.Pressed) this.focus.buttons.add(button)
    else this.focus.buttons.delete(button)
    const serial = this.nextSerial()
    recordInputSerial(this.focus, serial, pressId)
    for (const seat of this.seats.values()) {
      for (const ptrId of seat.pointers) {
        this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.Button, [
          serial,
          timeMs >>> 0,
          button >>> 0,
          state >>> 0,
        ])
        this.#sendPointerFrame(ptrId)
      }
    }
    if (state === WlPointerButtonState.Pressed) this.pointerConstraints.buttonPressed()
    return serial
  }

  /** End only presses admitted here. A queued hit may have lost its surface before delivery. */
  endPointerInput(timeMs: number): void {
    for (const button of this.focus.buttons) {
      this.sendPointerButton(timeMs, button, WlPointerButtonState.Released)
    }
    // One cancel covers the connection, even when a popup owns some of the touches.
    if (this.focus.touchIds.size > 0) this.cancelTouches(Array.from(this.focus.touchIds))
    this.pointerConstraints.escapePressed()
    const { pointerSurfaceId } = this.focus
    if (pointerSurfaceId !== null) this.sendPointerLeave(pointerSurfaceId)
  }

  /** Does nothing for a surface without the focus: its id may name a newer one by now. */
  sendPointerLeave(surfaceId: number): number | null {
    if (this.focus.pointerSurfaceId !== surfaceId) return null
    this.focus.buttons.clear()
    this.pointerConstraints.pointerLeft(surfaceId)
    const serial = this.nextSerial()
    this.focus.pointerSurfaceId = null
    this.focus.pointerEnterSerial = null
    for (const seat of this.seats.values()) {
      for (const ptrId of seat.pointers) {
        this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.Leave, [serial, surfaceId])
        this.#sendPointerFrame(ptrId)
      }
    }
    return serial
  }

  setKeymap(keymap: ServedKeymap): void {
    this.#keymap = keymap
    for (const seat of this.seats.values()) {
      for (const keyboardId of seat.keyboards) this.#sendKeymap(keyboardId)
    }
  }

  #sendKeymap(keyboardId: number): void {
    const keymap = this.#keymap
    if (!keymap) return
    const { fdHandle, size } = keymap.spec
    this.sendEvent(
      keyboardId,
      InterfaceName.WlKeyboard,
      WlKeyboardEvent.Keymap,
      [WlKeyboardKeymapFormat.XkbV1, fdHandle, size],
      keymap.beginSend(),
    )
  }

  sendKeyboardInit(keyboardId: number, version: number): void {
    this.#sendKeymap(keyboardId)
    if (version >= 4) {
      this.sendEvent(keyboardId, InterfaceName.WlKeyboard, WlKeyboardEvent.RepeatInfo, [
        KEY_REPEAT_RATE_HZ,
        KEY_REPEAT_DELAY_MS,
      ])
    }
    const { keyboardSurfaceId, keyboardEnterSerial } = this.focus
    if (keyboardSurfaceId === null || keyboardEnterSerial === null) return
    this.#sendKeyboardEnterTo(keyboardId, keyboardEnterSerial, keyboardSurfaceId)
  }

  /** The protocol wants the modifiers after every `enter`, also when none are held. */
  #sendKeyboardEnterTo(keyboardId: number, serial: number, surfaceId: number): void {
    const keys = new Uint8Array(Uint32Array.from(this.focus.keys).buffer)
    this.sendEvent(keyboardId, InterfaceName.WlKeyboard, WlKeyboardEvent.Enter, [
      serial,
      surfaceId,
      keys,
    ])
    this.#sendModifiersTo(keyboardId, serial)
  }

  #sendModifiersTo(keyboardId: number, serial: number): void {
    const { depressed, latched, locked, group } = this.focus.modifiers
    this.sendEvent(keyboardId, InterfaceName.WlKeyboard, WlKeyboardEvent.Modifiers, [
      serial,
      depressed >>> 0,
      latched >>> 0,
      locked >>> 0,
      group >>> 0,
    ])
  }

  sendPointerAxis(
    timeMs: number,
    axis: number,
    value: number,
    discrete: number,
    source: number,
  ): void {
    if (this.focus.pointerSurfaceId === null) return
    for (const seat of this.seats.values()) {
      for (const ptrId of seat.pointers) {
        const obj = this.objects.get(ptrId)
        const version = obj?.version ?? 1
        if (version >= 5) {
          this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.AxisSource, [source >>> 0])
        }
        this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.Axis, [
          timeMs >>> 0,
          axis >>> 0,
          floatToFixed(value),
        ])
        if (discrete !== 0 && version >= 5 && version < 8) {
          this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.AxisDiscrete, [
            axis >>> 0,
            discrete | 0,
          ])
        }
        this.#sendPointerFrame(ptrId)
      }
    }
  }

  sendTouchDown(
    timeMs: number,
    surfaceId: number,
    touchId: number,
    x: number,
    y: number,
    pressId?: number,
  ): number {
    const serial = this.nextSerial()
    recordInputSerial(this.focus, serial, pressId)
    this.focus.touchIds.add(touchId)
    for (const seat of this.seats.values()) {
      for (const id of seat.touches) {
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Down, [
          serial,
          timeMs >>> 0,
          surfaceId,
          touchId | 0,
          floatToFixed(x),
          floatToFixed(y),
        ])
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Frame, [])
      }
    }
    return serial
  }

  sendTouchMotion(timeMs: number, touchId: number, x: number, y: number): void {
    if (!this.focus.touchIds.has(touchId)) return
    for (const seat of this.seats.values()) {
      for (const id of seat.touches) {
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Motion, [
          timeMs >>> 0,
          touchId | 0,
          floatToFixed(x),
          floatToFixed(y),
        ])
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Frame, [])
      }
    }
  }

  sendTouchUp(timeMs: number, touchId: number): number | null {
    if (!this.focus.touchIds.delete(touchId)) return null
    const serial = this.nextSerial()
    for (const seat of this.seats.values()) {
      for (const id of seat.touches) {
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Up, [
          serial,
          timeMs >>> 0,
          touchId | 0,
        ])
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Frame, [])
      }
    }
    return serial
  }

  /** Wayland only cancels every touch at once, so rejected presses must not cancel siblings. */
  cancelTouches(touchIds: readonly number[]): boolean {
    if (!touchIds.some((id) => this.focus.touchIds.has(id))) return false
    this.focus.touchIds.clear()
    for (const seat of this.seats.values()) {
      for (const id of seat.touches) {
        this.sendEvent(id, InterfaceName.WlTouch, WlTouchEvent.Cancel, [])
      }
    }
    return true
  }

  sendKeyboardEnter(
    surfaceId: number,
    keys: readonly number[] = [],
    modifiers: ModifierMasks = NO_MODIFIERS,
    focusGen = 0,
  ): number {
    const serial = this.nextSerial()
    this.focus.keyboardSurfaceId = surfaceId
    this.focus.keyboardEnterSerial = serial
    this.#keyboardFocusGen = focusGen
    this.#keyboardSurfaceIncarnation = this.surfaces.get(surfaceId)?.incarnation ?? null
    recordInputSerial(this.focus, serial)
    this.focus.keys.clear()
    this.focus.modifiers = modifiers
    for (const key of keys) this.focus.keys.add(key)
    for (const seat of this.seats.values()) {
      for (const kbdId of seat.keyboards) this.#sendKeyboardEnterTo(kbdId, serial, surfaceId)
    }
    for (const ti of this.textInputs.values()) {
      sendTextInputEnter(this, ti, surfaceId)
    }
    this.#askForTextField(surfaceId)
    this.pointerConstraints.keyboardEntered()
    return serial
  }

  sendKeyboardModifiers(
    depressed: number,
    latched: number,
    locked: number,
    group: number,
  ): number | null {
    if (this.focus.keyboardSurfaceId === null) return null
    this.focus.modifiers = { depressed, latched, locked, group }
    const serial = this.nextSerial()
    for (const seat of this.seats.values()) {
      for (const kbdId of seat.keyboards) this.#sendModifiersTo(kbdId, serial)
    }
    return serial
  }

  sendKeyboardKey(timeMs: number, key: number, state: number): number | null {
    if (this.focus.keyboardSurfaceId === null) return null
    if (state === WlKeyboardKeyState.Released) this.focus.keys.delete(key)
    else this.focus.keys.add(key)
    const serial = this.nextSerial()
    recordInputSerial(this.focus, serial)
    for (const seat of this.seats.values()) {
      for (const kbdId of seat.keyboards) {
        this.sendEvent(kbdId, InterfaceName.WlKeyboard, WlKeyboardEvent.Key, [
          serial,
          timeMs >>> 0,
          key >>> 0,
          state >>> 0,
        ])
      }
    }
    return serial
  }

  /** Does nothing for a surface without the focus, as `sendPointerLeave`. */
  sendKeyboardLeave(surfaceId: number): number | null {
    if (this.focus.keyboardSurfaceId !== surfaceId) return null
    const serial = this.nextSerial()
    this.#endKeyboardFocus(surfaceId)
    for (const seat of this.seats.values()) {
      for (const kbdId of seat.keyboards) {
        this.sendEvent(kbdId, InterfaceName.WlKeyboard, WlKeyboardEvent.Leave, [serial, surfaceId])
      }
    }
    return serial
  }

  sendTextInputCommit(commit: TextInputCommitPayload, focusGen?: number): boolean {
    if (focusGen !== undefined && focusGen !== this.#keyboardFocusGen) return false
    let delivered = false
    for (const ti of this.textInputs.values()) {
      if (sendTextInputCommit(this, ti, commit)) delivered = true
    }
    return delivered
  }

  addDataDevice(device: DataDeviceState): void {
    this.dataDevices.set(device.id, device)
    this.#onDataDevice?.(device)
  }

  publishSelectionOffer(
    source: DataSourceState | null,
    mimeTypes: readonly string[],
    sourceConnectionGen: number | null = source ? this.connectionGen : null,
    hostOwned = false,
    devices: Iterable<DataDeviceState> = this.dataDevices.values(),
  ): void {
    for (const device of devices) {
      if (device.destroyed) continue
      if (source === null && !hostOwned && mimeTypes.length === 0) {
        device.activeSelectionOfferId = null
        this.sendEvent(device.id, InterfaceName.WlDataDevice, WlDataDeviceEvent.Selection, [0])
        continue
      }
      const offerState: DataOfferState = {
        id: 0,
        version: device.version,
        source,
        sourceConnectionGen,
        hostOwned,
        mimeTypes: mimeTypes.slice(),
        destroyed: false,
        acceptedMime: null,
        finished: false,
      }
      const obj = this.objects.allocateServer(InterfaceName.WlDataOffer, device.version, offerState)
      ;(offerState as { id: number }).id = obj.id
      this.sendEvent(device.id, InterfaceName.WlDataDevice, WlDataDeviceEvent.DataOffer, [obj.id])
      for (const mime of mimeTypes) {
        this.sendEvent(obj.id, InterfaceName.WlDataOffer, WlDataOfferEvent.Offer, [mime])
      }
      device.activeSelectionOfferId = obj.id
      this.sendEvent(device.id, InterfaceName.WlDataDevice, WlDataDeviceEvent.Selection, [obj.id])
    }
  }

  handleDataOfferReceive(offer: DataOfferState, mimeType: string, fdHandle: number): void {
    if (!offer.mimeTypes.includes(mimeType)) {
      this.sink.closeFd(fdHandle)
      return
    }
    if (offer.hostOwned) {
      if (this.sink.onHostSelectionReceive) {
        this.sink.onHostSelectionReceive(this.connectionGen, mimeType, fdHandle)
      } else {
        this.sink.closeFd(fdHandle)
      }
      return
    }
    if (!offer.source || offer.source.destroyed) {
      this.sink.closeFd(fdHandle)
      return
    }
    const owner =
      offer.sourceConnectionGen !== null && offer.sourceConnectionGen !== this.connectionGen
        ? this.#resolveConnection?.(offer.sourceConnectionGen)
        : this
    if (!owner || owner.dead) {
      this.sink.closeFd(fdHandle)
      return
    }
    owner.forwardDataSourceSend(offer.source, mimeType, fdHandle)
  }

  sendDataSourceCancelled(source: DataSourceState): void {
    if (this.#dead || source.destroyed) return
    this.sendEvent(source.id, InterfaceName.WlDataSource, WlDataSourceEvent.Cancelled, [])
  }

  forwardDataSourceSend(source: DataSourceState, mimeType: string, fdHandle: number): void {
    if (source.destroyed) {
      this.sink.closeFd(fdHandle)
      return
    }
    // Wait until the transport finishes transferring the FD before releasing the server's handle.
    this.sendEvent(
      source.id,
      InterfaceName.WlDataSource,
      WlDataSourceEvent.Send,
      [mimeType, fdHandle],
      () => this.sink.closeFd(fdHandle),
    )
  }

  failProtocol(error: ProtocolError): void {
    if (this.#dead) return
    this.sendEvent(ObjectIdRange.DisplayId, InterfaceName.WlDisplay, WlDisplayEvent.Error, [
      error.objectId,
      error.code,
      error.message,
    ])
    this.dispose()
  }

  dispose(): void {
    if (this.#dead) return
    this.#dead = true
    for (const fd of this.#inbound.drainRemainingFds()) {
      this.sink.closeFd(fd)
    }
    for (const surface of this.surfaces.values()) {
      dropSurfaceContent(this, surface)
    }
    this.surfaces.clear()
    this.xdgSurfacesBySurface.clear()
    this.popupStack.length = 0
    this.outputs.clear()
    this.seats.clear()
    this.dataDevices.clear()
    this.textInputs.clear()
    this.pointerConstraints.clear()
    this.#activeSelectionSource = null
    this.webGpu.disposeAll()
    this.shm.disposeAll()
    this.objects.clear()
    this.#transport.close()
    this.sink.onClientDisconnected?.(this.connectionGen)
  }

  #sendPointerFrame(ptrId: number): void {
    const obj = this.objects.get(ptrId)
    if (obj && obj.version >= 5) {
      this.sendEvent(ptrId, InterfaceName.WlPointer, WlPointerEvent.Frame, [])
    }
  }

  #dispatchOne(objectId: number, opcode: number, size: number): void {
    const obj = this.objects.get(objectId)
    if (!obj) {
      if (this.objects.isZombie(objectId)) {
        // Requests targeting destroyed object IDs are protocol errors.
        throw new ProtocolError(
          ObjectIdRange.DisplayId,
          WlDisplayError.InvalidObject,
          `request sent to destroyed object ${objectId}`,
        )
      }
      throw new ProtocolError(
        ObjectIdRange.DisplayId,
        WlDisplayError.InvalidObject,
        `unknown object id ${objectId}`,
      )
    }
    const ifaceSpec = PROTOCOL_INTERFACES[obj.iface]
    const msgSpec = ifaceSpec?.requests[opcode]
    if (!msgSpec) {
      throw new ProtocolError(
        objectId,
        WlDisplayError.InvalidMethod,
        `invalid opcode ${opcode} for ${obj.iface}`,
      )
    }
    if (msgSpec[1] > obj.version) {
      throw new ProtocolError(
        objectId,
        WlDisplayError.InvalidMethod,
        `${obj.iface}.${msgSpec[0]} requires version ${msgSpec[1]}, bound at ${obj.version}`,
      )
    }
    const args = this.#inbound.consumeAndDecode({ objectId, opcode, size }, msgSpec)
    this.#routeRequest(obj, opcode, args)
  }

  #routeRequest(obj: ProtocolObject, opcode: number, args: readonly DecodedArg[]): void {
    if (dispatchCoreRequest(this, obj, opcode, args)) return
    if (dispatchShellRequest(this, obj, opcode, args)) return
    if (this.pointerConstraints.dispatch(obj, opcode, args)) return
    throw new ProtocolError(
      obj.id,
      WlDisplayError.InvalidMethod,
      `unhandled request ${obj.iface}#${opcode}`,
    )
  }

  #handleError(err: unknown): void {
    if (err instanceof ProtocolError) {
      this.failProtocol(err)
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    this.failProtocol(
      new ProtocolError(ObjectIdRange.DisplayId, WlDisplayError.Implementation, msg),
    )
  }
}

function hasMaximizeOrFullscreenTransition(
  previous: ToplevelConfigureSpec | null,
  next: ToplevelConfigureSpec,
): boolean {
  const prevMax = previous?.states.includes(XdgToplevelStateFlag.Maximized) ?? false
  const nextMax = next.states.includes(XdgToplevelStateFlag.Maximized)
  const prevFull = previous?.states.includes(XdgToplevelStateFlag.Fullscreen) ?? false
  const nextFull = next.states.includes(XdgToplevelStateFlag.Fullscreen)
  return prevMax !== nextMax || prevFull !== nextFull
}
