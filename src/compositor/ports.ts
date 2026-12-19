import type { ConfigureSerial, WindowStateKeyValue, WindowStateSet } from '../wm/contract'
import type { PopupRules } from './popup-placement'
import type { BufferHold } from './surface'

export const FdKind = {
  File: 'file',
  PipeRead: 'pipe-read',
  PipeWrite: 'pipe-write',
} as const

export type FdKindValue = (typeof FdKind)[keyof typeof FdKind]

export interface TransferredFd {
  readonly handle: number
  readonly kind: FdKindValue
}

export interface PeerCredentials {
  readonly pid: number
  readonly uid: number
  readonly gid: number
}

export interface SocketPeer {
  readonly credentials: PeerCredentials
  readonly generation?: number
  readonly graphicsEligible?: boolean
}

export interface GpuPeer {
  readonly pid: number
  readonly generation: number
}

export interface GpuKey {
  readonly connectionGen: number
  readonly bindingKey: number
  readonly resizeGeneration: number
}

export interface GpuTarget extends GpuKey {
  readonly peer: GpuPeer
  readonly surfaceId: number
  readonly surfaceIncarnation: number
}

export interface ClientTransport {
  readonly peer?: SocketPeer
  send(bytes: Uint8Array, fds?: readonly number[]): void | Promise<void>
  close(): void
}

export interface CompositorQuotas {
  readonly maxObjectsPerClient: number
  readonly maxInboundBytes: number
  readonly maxInboundFds: number
  readonly maxOutboundBytes: number
  readonly maxMessageBytes: number
  readonly maxMessagesPerTurn: number
  readonly maxShmPoolsPerClient: number
  readonly maxBuffersPerClient: number
  readonly maxSurfacesPerClient: number
  readonly maxFrameCallbacksPerSurface: number
  readonly maxWebGpuBindingsPerClient: number
  readonly maxRelativePointersPerClient: number
}

export const DEFAULT_COMPOSITOR_QUOTAS: CompositorQuotas = {
  maxObjectsPerClient: 4096,
  maxInboundBytes: 1024 * 1024,
  maxInboundFds: 256,
  maxOutboundBytes: 2 * 1024 * 1024,
  maxMessageBytes: 65_536,
  maxMessagesPerTurn: 64,
  maxShmPoolsPerClient: 64,
  maxBuffersPerClient: 512,
  maxSurfacesPerClient: 128,
  maxFrameCallbacksPerSurface: 64,
  maxWebGpuBindingsPerClient: 16,
  maxRelativePointersPerClient: 16,
}

export interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface CommittedBufferSnapshot {
  readonly bufferId: number
  readonly fdHandle: number
  readonly offset: number
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly format: number
}

export interface CommittedWebGpuBufferSnapshot {
  readonly bufferId: number
  readonly bindingKey: number
  readonly ticket: number
  readonly resizeGeneration: number
  readonly width: number
  readonly height: number
}

export const NO_LINK = 0

/**
 * A surface in its role as a subsurface. Every `get_subsurface` gets a higher `link`, so a commit
 * that still names an ended role cannot take the surface back from its next parent.
 */
export interface SubsurfaceLink {
  readonly surfaceId: number
  readonly incarnation: number
  readonly link: number
}

export interface SubsurfaceSnapshot extends SubsurfaceLink {
  readonly x: number
  readonly y: number
}

export interface ViewportSnapshot {
  readonly srcX: number
  readonly srcY: number
  readonly srcWidth: number
  readonly srcHeight: number
  readonly dstWidth: number
  readonly dstHeight: number
}

export interface KeymapSpec {
  readonly fdHandle: number
  readonly size: number
}

export interface SurfaceCommitEvent {
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly commitSeq: number
  readonly buffer: CommittedBufferSnapshot | null
  readonly webGpuBuffer: CommittedWebGpuBufferSnapshot | null
  readonly bufferChanged: boolean
  /** The hold on `buffer` if the page is to get its pixels, for `WaylandConnection.beginRead`. */
  readonly toRead: BufferHold | null
  /**
   * The page does not get the frame that the commit is about. Nothing shows the surface yet, or its
   * WebGPU binding ended before the commit applied.
   */
  readonly frameMissing: boolean
  readonly surfaceDamage: readonly Rect[]
  readonly bufferDamage: readonly Rect[]
  readonly bufferScale: number
  readonly bufferTransform: number
  readonly inputRegion: readonly Rect[] | null
  readonly viewport: ViewportSnapshot | null
  /** The part of the surface that the client set as its window. */
  readonly windowGeometry: Rect | null
  /** The window manager's serial of the configure this commit answers. */
  readonly answers: ConfigureSerial
  /** Where a popup goes with this commit, from the window geometry of its parent. */
  readonly popupGeometry: Rect | null
  readonly subsurfacesBelow: readonly SubsurfaceSnapshot[]
  readonly subsurfacesAbove: readonly SubsurfaceSnapshot[]
  readonly hasFrameCallbacks: boolean
}

export interface ToplevelStateSnapshot {
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly toplevelId: number
  readonly toplevelIncarnation: number
  readonly title: string
  readonly appId: string
  /** A window that is open when the page hears this. */
  readonly parentToplevelId: number | null
  readonly minWidth: number
  readonly minHeight: number
  readonly maxWidth: number
  readonly maxHeight: number
}

/** A toplevel's initial commit, with the state the client requested before it. */
export interface ToplevelRegistration extends ToplevelStateSnapshot {
  readonly requested: WindowStateSet
  /** A maximize or fullscreen request before registration still awaits its configure. */
  readonly stateReply: boolean
}

export interface PopupStateSnapshot {
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly popupId: number
  readonly popupIncarnation: number
  readonly parentSurfaceId: number
  readonly parentSurfaceIncarnation: number
  readonly grabbed: boolean
}

/** Tells a popup from a later one that has its id. */
export interface PopupTarget {
  readonly connectionGen: number
  readonly popupId: number
  readonly popupIncarnation: number
}

/** Asks the page where a popup goes: only the page knows where its parent is. */
export interface PopupPlacementRequest extends PopupTarget {
  readonly rules: PopupRules
  /** Names the `reposition` that asks for it, or `null` for a popup that opens. */
  readonly token: number | null
}

export interface PopupPlacement extends PopupTarget {
  /** From the window geometry of its parent. */
  readonly geometry: Rect
  /** The token of the request, or `null` also when the page places the popup again by itself. */
  readonly token: number | null
}

export interface CursorUpdateEvent {
  readonly connectionGen: number
  readonly serial: number
  readonly surfaceId: number | null
  readonly surfaceIncarnation: number | null
  readonly hotspotX: number
  readonly hotspotY: number
}

export interface SelectionOfferEvent {
  readonly connectionGen: number
  readonly sourceId: number | null
  readonly mimeTypes: readonly string[]
}

export interface TextInputStateEvent {
  readonly connectionGen: number
  readonly surfaceId: number | null
  readonly enabled: boolean
  readonly cursorRect: Rect
}

export interface TextInputCommitPayload {
  readonly preeditText: string | null
  readonly preeditBeginByte: number
  readonly preeditEndByte: number
  readonly commitText: string | null
  readonly deleteBeforeBytes: number
  readonly deleteAfterBytes: number
}

export const PointerLockOutcome = {
  Locked: 'locked',
  Failed: 'failed',
  Released: 'released',
} as const

export type PointerLockOutcomeValue = (typeof PointerLockOutcome)[keyof typeof PointerLockOutcome]

/** One page Pointer Lock request; `token` is unique per activation attempt. */
export interface PointerLockTarget {
  readonly connectionGen: number
  readonly token: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
}

export interface CompositorSink {
  closeFd(handle: number): void
  /** One content update: the surface, then every synchronized descendant it took along. */
  onSurfaceCommitted?(events: readonly SurfaceCommitEvent[]): void
  /** The role object or a parent is gone, which hides the surface whatever is committed. */
  onSubsurfaceRemoved?(connectionGen: number, subsurface: SubsurfaceLink): void
  /** No later event names the surface as this incarnation. */
  onSurfaceRetired?(connectionGen: number, surfaceId: number, incarnation: number): void
  onToplevelRegistered?(registration: ToplevelRegistration): void
  /** Metadata changed (title, app id, size limits, parent); never window state. */
  onToplevelUpdated?(snapshot: ToplevelStateSnapshot): void
  /** An edge-triggered `set_*`/`unset_*` state request after registration. */
  onToplevelStateRequested?(
    connectionGen: number,
    toplevelId: number,
    state: WindowStateKeyValue,
    value: boolean,
  ): void
  onToplevelUnmapped?(connectionGen: number, toplevelId: number): void
  onToplevelMoveRequested?(connectionGen: number, toplevelId: number, serial: number): void
  onToplevelResizeRequested?(
    connectionGen: number,
    toplevelId: number,
    serial: number,
    edges: number,
  ): void
  onPopupRegistered?(snapshot: PopupStateSnapshot): void
  /**
   * `WaylandConnection.popupPlaced` is the answer. The surface is that of the window which the popup
   * opened from, by way of other popups or not.
   */
  onPopupPlacementRequested?(request: PopupPlacementRequest, windowKey: string): void
  onPopupUnmapped?(connectionGen: number, popupId: number): void
  onCursorUpdated?(event: CursorUpdateEvent): void
  onSelectionChanged?(event: SelectionOfferEvent): void
  onHostSelectionReceive?(connectionGen: number, mimeType: string, fdHandle: number): void
  onTextInputStateChanged?(event: TextInputStateEvent): void
  onWebGpuBind?(target: GpuTarget): void
  onWebGpuUnbind?(connectionGen: number, bindingKey: number, resizeGeneration: number): void
  onWebGpuAbandonTicket?(
    connectionGen: number,
    bindingKey: number,
    resizeGeneration: number,
    ticket: number,
  ): void
  onPointerLockRequested?(target: PointerLockTarget): void
  onPointerLockCancelled?(connectionGen: number, token: number): void
  onClientDisconnected?(connectionGen: number): void
}

export interface OutputConfig {
  readonly width: number
  readonly height: number
  readonly refreshMilliHz: number
  readonly scale: number
  readonly name: string
  readonly description: string
}

export const DEFAULT_OUTPUT_CONFIG: OutputConfig = {
  width: 1280,
  height: 720,
  refreshMilliHz: 60_000,
  scale: 1,
  name: 'WAFFLE-1',
  description: 'Waffle Browser Display',
}
