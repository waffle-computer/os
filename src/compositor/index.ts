export { WaylandConnection, type ConnectionContext, type GlobalSpec } from './connection'
export {
  boundingRect,
  clipRect,
  geometriesCompatible,
  isSwappedTransform,
  logicalSurfaceSize,
  mapSurfaceDamageToBuffer,
  resolveBufferDamage,
  type BufferGeometry,
} from './damage'
export {
  FrameRevisionLatch,
  RevisionPhase,
  type RevisionPhaseValue,
  type StagedRevision,
} from './frame-latch'
export { ObjectIdRange, ObjectRegistry, type ProtocolObject } from './objects'
export {
  DEFAULT_COMPOSITOR_QUOTAS,
  DEFAULT_OUTPUT_CONFIG,
  FdKind,
  PointerLockOutcome,
  type PointerLockOutcomeValue,
  type PointerLockTarget,
  type ClientTransport,
  type PeerCredentials,
  type SocketPeer,
  type CommittedBufferSnapshot,
  type CommittedWebGpuBufferSnapshot,
  type CompositorQuotas,
  type CompositorSink,
  type CursorUpdateEvent,
  type FdKindValue,
  type OutputConfig,
  type PopupStateSnapshot,
  type Rect,
  type SelectionOfferEvent,
  type SubsurfaceSnapshot,
  type SurfaceCommitEvent,
  type ToplevelStateSnapshot,
  type TransferredFd,
  type ViewportSnapshot,
} from './ports'
export * from './protocol/enums'
export {
  ArgKind,
  PROTOCOL_INTERFACES,
  type ArgKindValue,
  type InterfaceSpec,
  type MessageSpec,
} from './protocol/tables'
export { DEFAULT_ADVERTISED_GLOBALS, WaylandServer, type WaylandServerOptions } from './server'
export { isSupportedShmFormat, ShmManager, type ShmBuffer, type ShmPool } from './shm'
export {
  SurfaceRole,
  type SurfaceBuffer,
  type SurfaceRoleValue,
  type SurfaceState,
} from './surface'
export {
  BufferKind,
  NO_PRESENT_TICKET,
  WebGpuManager,
  type WebGpuBinding,
  type WebGpuBuffer,
  type WebGpuManagerCallbacks,
} from './webgpu'
export {
  align4,
  encodeMessage,
  fixedToFloat,
  floatToFixed,
  InboundQueue,
  ProtocolError,
  WireConst,
  type DecodedArg,
  type EncodeArg,
  type UntypedNewId,
  type WireHeader,
} from './wire'
export { CompositorHost, type CompositorHostOptions, type WorkerPort } from './host'
export {
  LocalListenerClient,
  LocalSocketTransport,
  ReadRectsPortClient,
  type LocalReply,
  type ReadRectsCall,
  type ReceivedHandleInfo,
} from './local-port'
export { CompositorWorkerSession, type WorkerEmit } from './worker-session'
export {
  PixelFormatName,
  WorkerInType,
  WorkerOutType,
  type InputTarget,
  type PackedDamageRect,
  type PixelFormatNameValue,
  type SurfaceCommitPayload,
  type ToplevelTarget,
  type WorkerInMessage,
  type WorkerOutMessage,
} from './worker-protocol'
export { computePopupGeometry, type XdgPositionerState } from './xdg'
