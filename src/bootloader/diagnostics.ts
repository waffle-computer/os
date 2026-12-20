import { documentId } from '../update/verify'
import {
  PROBE_TIMEOUT_MS,
  ProbeGroup,
  ProbeStatus,
  type DiagnosticProbe,
  type DiagnosticSection,
  type DiagnosticsReport,
  type FirmwareInfo,
} from './contract'

const ABORT_ERROR_NAME = 'AbortError'
const TIMEOUT_ERROR_NAME = 'TimeoutError'
const MIB = 1024 * 1024
const GIB = 1024 * MIB
const FALLBACK_SUFFIX = '(2D canvas fallback)'
const DEV_BUILD_ID = 'dev'

export interface DiagnosticsGpuAdapterInfo {
  readonly vendor?: unknown
  readonly architecture?: unknown
  readonly device?: unknown
  readonly description?: unknown
}

export interface DiagnosticsGpuLimits {
  readonly maxTextureDimension2D?: unknown
  readonly maxBufferSize?: unknown
}

export interface DiagnosticsGpuAdapter {
  readonly info?: DiagnosticsGpuAdapterInfo
  readonly features?: { readonly size?: unknown }
  readonly limits?: DiagnosticsGpuLimits
}

export interface DiagnosticsGpu {
  getPreferredCanvasFormat?(): unknown
  requestAdapter?(): Promise<DiagnosticsGpuAdapter | null | undefined>
}

export interface DiagnosticsStorageEstimate {
  readonly usage?: unknown
  readonly quota?: unknown
}

export interface DiagnosticsStorage {
  getDirectory?(): Promise<unknown>
  estimate?(): Promise<DiagnosticsStorageEstimate>
  persisted?(): Promise<boolean>
}

export interface DiagnosticsLocks {
  readonly request?: unknown
}

export interface DiagnosticsViewport {
  readonly width: number
  readonly height: number
  readonly devicePixelRatio: number
}

/** Injectable browser environment surface so unit tests can simulate every edge case cleanly. */
export interface DiagnosticsEnv {
  readonly isSecureContext?: boolean
  readonly isTopLevel?: boolean
  readonly crossOriginIsolated?: boolean
  readonly hasSharedArrayBuffer?: boolean
  readonly hasAtomicsWaitAsync?: boolean
  readonly hasWebAssembly?: boolean
  readonly hasWorker?: boolean
  readonly gpu?: DiagnosticsGpu | null
  readonly storage?: DiagnosticsStorage | null
  readonly locks?: DiagnosticsLocks | null
  readonly hardwareConcurrency?: number | null
  readonly maxTouchPoints?: number | null
  readonly viewport?: DiagnosticsViewport | null
  readonly coarsePointer?: boolean
  readonly reducedMotion?: boolean
  readonly userAgent?: string | null
  readonly buildId?: string | null
  readonly now?: () => Date
  readonly timeoutMs?: number
}

class ProbeTimeoutError extends Error {
  override readonly name = TIMEOUT_ERROR_NAME
  constructor() {
    super('Probe timed out')
  }
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error('Diagnostics aborted')
  error.name = ABORT_ERROR_NAME
  return error
}

function isBatchAborted(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted)
}

function errorLabel(error: unknown): string {
  if (error instanceof ProbeTimeoutError) return 'timed out'
  if (error instanceof Error && error.name) return error.name
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = Reflect.get(error, 'name')
    if (typeof name === 'string' && name) return name
  }
  return 'error'
}

function runWithRace<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): { readonly promise: Promise<T>; readonly cleanup: () => void } {
  let onAbort: (() => void) | undefined
  let settled = false
  const { promise, resolve, reject } = Promise.withResolvers<T>()

  const settleResolve = (value: T) => {
    if (settled) return
    settled = true
    resolve(value)
  }
  const settleReject = (error: unknown) => {
    if (settled) return
    settled = true
    reject(error)
  }

  const timer = setTimeout(() => settleReject(new ProbeTimeoutError()), timeoutMs)
  if (signal) {
    onAbort = () => settleReject(abortError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
  }
  Promise.resolve().then(work).then(settleResolve, settleReject)

  const cleanup = () => {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
  return { promise, cleanup }
}

/** Bound an async probe by `timeoutMs` and `signal`, cleaning up timer and abort listener. */
export async function withTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw abortError(signal.reason)
  const { promise, cleanup } = runWithRace(work, timeoutMs, signal)
  try {
    return await promise
  } finally {
    cleanup()
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GiB`
  return `${(bytes / MIB).toFixed(1)} MiB`
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function checkTopLevel(): boolean {
  try {
    if (typeof globalThis.self === 'undefined' || typeof globalThis.top === 'undefined') {
      return true
    }
    return globalThis.self === globalThis.top
  } catch {
    return false
  }
}

function readMediaMatch(query: string): boolean {
  try {
    return Boolean(globalThis.matchMedia?.(query)?.matches)
  } catch {
    return false
  }
}

function readDocumentBuildId(): string | undefined {
  if (typeof document === 'undefined') return undefined
  try {
    return documentId()
  } catch {
    return undefined
  }
}

function readViewport(): DiagnosticsViewport | null {
  if (typeof window === 'undefined') return null
  const width = window.innerWidth
  const height = window.innerHeight
  if (!isFiniteNonNegative(width) || !isFiniteNonNegative(height)) return null
  const dpr = window.devicePixelRatio
  return {
    width: Math.round(width),
    height: Math.round(height),
    devicePixelRatio: isFiniteNonNegative(dpr) && dpr > 0 ? dpr : 1,
  }
}

function readGpu(env: DiagnosticsEnv | undefined): DiagnosticsGpu | null | undefined {
  if (env && 'gpu' in env) return env.gpu
  const nav = globalThis.navigator as { readonly gpu?: DiagnosticsGpu } | undefined
  return nav?.gpu
}

function readStorage(env: DiagnosticsEnv | undefined): DiagnosticsStorage | null | undefined {
  if (env && 'storage' in env) return env.storage
  return globalThis.navigator?.storage
}

function readLocks(env: DiagnosticsEnv | undefined): DiagnosticsLocks | null | undefined {
  if (env && 'locks' in env) return env.locks
  return globalThis.navigator?.locks
}

function probeSecureContext(env: DiagnosticsEnv | undefined): DiagnosticProbe {
  const secure = env?.isSecureContext ?? Boolean(globalThis.isSecureContext)
  const topLevel = env?.isTopLevel ?? checkTopLevel()
  if (secure && topLevel) {
    return { label: 'Secure context', status: ProbeStatus.Pass, detail: 'secure · top-level' }
  }
  if (!secure && !topLevel) {
    return { label: 'Secure context', status: ProbeStatus.Fail, detail: 'insecure · embedded' }
  }
  if (!secure) {
    return { label: 'Secure context', status: ProbeStatus.Fail, detail: 'insecure context' }
  }
  return { label: 'Secure context', status: ProbeStatus.Fail, detail: 'embedded (not top-level)' }
}

function probeCapabilities(env: DiagnosticsEnv | undefined): DiagnosticSection {
  const isolated = env?.crossOriginIsolated ?? Boolean(globalThis.crossOriginIsolated)
  const hasSab = env?.hasSharedArrayBuffer ?? typeof SharedArrayBuffer === 'function'
  const hasWaitAsync =
    env?.hasAtomicsWaitAsync ??
    (typeof Atomics === 'object' && typeof Atomics.waitAsync === 'function')
  const hasWasm = env?.hasWebAssembly ?? typeof WebAssembly === 'object'
  const hasWorker = env?.hasWorker ?? typeof Worker === 'function'

  const wasmWorkerProbe = buildWasmWorkerProbe(hasWasm, hasWorker)

  return {
    title: ProbeGroup.Capabilities,
    probes: [
      probeSecureContext(env),
      {
        label: 'Cross-origin isolated',
        status: isolated ? ProbeStatus.Pass : ProbeStatus.Fail,
        detail: isolated ? 'COOP + COEP active' : 'missing COOP/COEP headers',
      },
      {
        label: 'SharedArrayBuffer',
        status: hasSab ? ProbeStatus.Pass : ProbeStatus.Fail,
        detail: hasSab ? 'available' : 'unavailable',
      },
      {
        label: 'Atomics.waitAsync',
        status: hasWaitAsync ? ProbeStatus.Pass : ProbeStatus.Warn,
        detail: hasWaitAsync ? 'available' : 'unavailable (sync fallback)',
      },
      wasmWorkerProbe,
    ],
  }
}

function buildWasmWorkerProbe(hasWasm: boolean, hasWorker: boolean): DiagnosticProbe {
  if (hasWasm && hasWorker) {
    return { label: 'WebAssembly & Workers', status: ProbeStatus.Pass, detail: 'available' }
  }
  if (!hasWasm && !hasWorker) {
    return { label: 'WebAssembly & Workers', status: ProbeStatus.Fail, detail: 'unavailable' }
  }
  const missing = hasWasm ? 'Worker unavailable' : 'WebAssembly unavailable'
  return { label: 'WebAssembly & Workers', status: ProbeStatus.Fail, detail: missing }
}

function readPreferredFormat(gpu: DiagnosticsGpu): string | undefined {
  if (typeof gpu.getPreferredCanvasFormat !== 'function') return undefined
  try {
    const value = gpu.getPreferredCanvasFormat()
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed || undefined
  } catch {
    return undefined
  }
}

function readAdapterLabel(adapter: DiagnosticsGpuAdapter): string[] {
  let info: DiagnosticsGpuAdapterInfo | undefined
  try {
    info = adapter.info
  } catch {
    return []
  }
  if (!info) return []
  const raw = [info.vendor, info.architecture, info.device, info.description]
  const parts: string[] = []
  for (const field of raw) {
    if (typeof field !== 'string') continue
    const trimmed = field.replace(/\s+/g, ' ').trim()
    if (!trimmed) continue
    if (parts.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) continue
    parts.push(trimmed)
    if (parts.length >= 2) break
  }
  return parts
}

function readFeatureCount(adapter: DiagnosticsGpuAdapter): number | undefined {
  try {
    const size = adapter.features?.size
    return isFiniteNonNegative(size) ? size : undefined
  } catch {
    return undefined
  }
}

function readLimitValue(
  adapter: DiagnosticsGpuAdapter,
  key: keyof DiagnosticsGpuLimits,
): number | undefined {
  try {
    const value = adapter.limits?.[key]
    return isFiniteNonNegative(value) ? value : undefined
  } catch {
    return undefined
  }
}

function formatAdapterSummary(adapter: DiagnosticsGpuAdapter, format: string | undefined): string {
  const parts = readAdapterLabel(adapter)
  if (format) parts.push(format)
  const featureCount = readFeatureCount(adapter)
  if (featureCount !== undefined) parts.push(`${featureCount} features`)
  const max2d = readLimitValue(adapter, 'maxTextureDimension2D')
  if (max2d !== undefined) parts.push(`max2D ${max2d}`)
  const maxBuf = readLimitValue(adapter, 'maxBufferSize')
  if (maxBuf !== undefined) parts.push(`maxBuf ${formatBytes(maxBuf)}`)
  return parts.length > 0 ? parts.join(' · ') : 'adapter available'
}

async function probeWebGpu(
  env: DiagnosticsEnv | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<DiagnosticProbe> {
  const gpu = readGpu(env)
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return {
      label: 'WebGPU',
      status: ProbeStatus.Fallback,
      detail: `unavailable ${FALLBACK_SUFFIX}`,
    }
  }
  const format = readPreferredFormat(gpu)
  try {
    const adapter = await withTimeout(() => gpu.requestAdapter!(), timeoutMs, signal)
    if (!adapter) {
      return {
        label: 'WebGPU',
        status: ProbeStatus.Fallback,
        detail: `no adapter ${FALLBACK_SUFFIX}`,
      }
    }
    return {
      label: 'WebGPU',
      status: ProbeStatus.Pass,
      detail: formatAdapterSummary(adapter, format),
    }
  } catch (error) {
    if (isBatchAborted(signal)) throw error
    return {
      label: 'WebGPU',
      status: ProbeStatus.Fallback,
      detail: `${errorLabel(error)} ${FALLBACK_SUFFIX}`,
    }
  }
}

async function probeOpfs(
  storage: DiagnosticsStorage | null | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<DiagnosticProbe> {
  if (typeof storage?.getDirectory !== 'function') {
    return { label: 'OPFS root', status: ProbeStatus.Fail, detail: 'unavailable' }
  }
  try {
    // Acquire the root handle only to verify access and drop it immediately without reading or writing.
    await withTimeout(() => storage.getDirectory!(), timeoutMs, signal)
    return { label: 'OPFS root', status: ProbeStatus.Pass, detail: 'accessible' }
  } catch (error) {
    if (isBatchAborted(signal)) throw error
    return { label: 'OPFS root', status: ProbeStatus.Fail, detail: errorLabel(error) }
  }
}

async function probeStorageEstimate(
  storage: DiagnosticsStorage | null | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<DiagnosticProbe> {
  if (typeof storage?.estimate !== 'function') {
    return { label: 'Storage estimate', status: ProbeStatus.Info, detail: 'unavailable' }
  }
  try {
    const estimate = await withTimeout(() => storage.estimate!(), timeoutMs, signal)
    const usage = isFiniteNonNegative(estimate?.usage) ? formatBytes(estimate.usage) : undefined
    const quota = isFiniteNonNegative(estimate?.quota) ? formatBytes(estimate.quota) : undefined
    if (!usage && !quota) {
      return { label: 'Storage estimate', status: ProbeStatus.Info, detail: 'unavailable' }
    }
    return {
      label: 'Storage estimate',
      status: ProbeStatus.Info,
      detail: `${usage ?? 'unknown'} / ${quota ?? 'unknown'}`,
    }
  } catch (error) {
    if (isBatchAborted(signal)) throw error
    return { label: 'Storage estimate', status: ProbeStatus.Info, detail: errorLabel(error) }
  }
}

async function probeStoragePersisted(
  storage: DiagnosticsStorage | null | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<DiagnosticProbe> {
  if (typeof storage?.persisted !== 'function') {
    return { label: 'Persistent storage', status: ProbeStatus.Info, detail: 'unknown' }
  }
  try {
    const persisted = await withTimeout(() => storage.persisted!(), timeoutMs, signal)
    return {
      label: 'Persistent storage',
      status: ProbeStatus.Info,
      detail: persisted ? 'yes' : 'no',
    }
  } catch (error) {
    if (isBatchAborted(signal)) throw error
    return { label: 'Persistent storage', status: ProbeStatus.Info, detail: 'unknown' }
  }
}

function probeWebLocks(env: DiagnosticsEnv | undefined): DiagnosticProbe {
  const locks = readLocks(env)
  // Feature detection only: never call locks.request() on Waffle locks or locks.query().
  const available = typeof locks?.request === 'function'
  return {
    label: 'Web Locks API',
    status: available ? ProbeStatus.Pass : ProbeStatus.Fail,
    detail: available ? 'available (not acquired)' : 'unavailable',
  }
}

function formatDpr(dpr: number): string {
  const rounded = Math.round(dpr * 100) / 100
  return `${rounded}x`
}

function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildEnvironmentSection(
  firmware: FirmwareInfo,
  env: DiagnosticsEnv | undefined,
): DiagnosticSection {
  const rawBuildId = env && 'buildId' in env ? env.buildId : readDocumentBuildId()
  const buildId =
    typeof rawBuildId === 'string' && rawBuildId.trim() ? rawBuildId.trim() : DEV_BUILD_ID

  const cores =
    env && 'hardwareConcurrency' in env
      ? env.hardwareConcurrency
      : globalThis.navigator?.hardwareConcurrency
  const touchPoints =
    env && 'maxTouchPoints' in env ? env.maxTouchPoints : globalThis.navigator?.maxTouchPoints
  const viewport = env && 'viewport' in env ? env.viewport : readViewport()
  const coarse = env?.coarsePointer ?? readMediaMatch('(any-pointer: coarse)')
  const reduced = env?.reducedMotion ?? readMediaMatch('(prefers-reduced-motion: reduce)')
  const rawUa = env && 'userAgent' in env ? env.userAgent : globalThis.navigator?.userAgent
  const userAgent = typeof rawUa === 'string' ? sanitizeSingleLine(rawUa) : ''

  const hwParts: string[] = []
  if (isFiniteNonNegative(cores) && cores > 0) {
    hwParts.push(`${cores} ${cores === 1 ? 'core' : 'cores'}`)
  }
  if (viewport) {
    hwParts.push(`${viewport.width}x${viewport.height} @${formatDpr(viewport.devicePixelRatio)}`)
  }
  if (isFiniteNonNegative(touchPoints)) {
    hwParts.push(`${touchPoints} touch`)
  }
  hwParts.push(coarse ? 'coarse pointer' : 'fine pointer')
  hwParts.push(reduced ? 'reduced motion' : 'motion normal')

  return {
    title: ProbeGroup.Build,
    probes: [
      {
        label: 'Runtime / Ghostty',
        status: ProbeStatus.Info,
        detail: `${firmware.runtimeVersion} / ${firmware.ghosttyVersion}`,
      },
      {
        label: 'Programs release',
        status: ProbeStatus.Info,
        detail: `${firmware.releaseTag} (ABI ${firmware.hostInterface}, ${firmware.familyCount} families)`,
      },
      {
        label: 'Build ID',
        status: ProbeStatus.Info,
        detail: buildId,
      },
      {
        label: 'Hardware / Viewport',
        status: ProbeStatus.Info,
        detail: hwParts.join(' · '),
      },
      {
        label: 'User agent',
        status: ProbeStatus.Info,
        detail: userAgent || 'unknown',
      },
    ],
  }
}

/** Run all read-only, non-mutating diagnostics probes in parallel with a 2 s timeout cap. */
export async function runDiagnostics(
  firmware: FirmwareInfo,
  signal?: AbortSignal,
  env?: DiagnosticsEnv,
): Promise<DiagnosticsReport> {
  if (signal?.aborted) throw abortError(signal.reason)
  const timeoutMs = env?.timeoutMs ?? PROBE_TIMEOUT_MS
  const storage = readStorage(env)

  const capabilities = probeCapabilities(env)
  const webLocks = probeWebLocks(env)
  const build = buildEnvironmentSection(firmware, env)

  const [webGpu, opfs, estimate, persisted] = await Promise.all([
    probeWebGpu(env, timeoutMs, signal),
    probeOpfs(storage, timeoutMs, signal),
    probeStorageEstimate(storage, timeoutMs, signal),
    probeStoragePersisted(storage, timeoutMs, signal),
  ])

  if (signal?.aborted) throw abortError(signal.reason)

  const timestamp = (env?.now ? env.now() : new Date()).toISOString()
  return {
    timestamp,
    sections: [
      capabilities,
      { title: ProbeGroup.Graphics, probes: [webGpu] },
      { title: ProbeGroup.Storage, probes: [opfs, estimate, persisted, webLocks] },
      build,
    ],
  }
}

function toAscii(text: string): string {
  return text
    .replace(/·/g, '|')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '?')
}

/** Format a DiagnosticsReport as an aligned plain-text ASCII report with zero secrets or paths. */
export function formatDiagnosticsReport(report: DiagnosticsReport): string {
  let labelWidth = 0
  let statusWidth = 0
  for (const section of report.sections) {
    for (const probe of section.probes) {
      labelWidth = Math.max(labelWidth, toAscii(probe.label).length)
      statusWidth = Math.max(statusWidth, toAscii(probe.status).length)
    }
  }

  const lines: string[] = ['WAFFLE OS DIAGNOSTICS', `Timestamp: ${toAscii(report.timestamp)}`]
  for (const section of report.sections) {
    lines.push('', `[${toAscii(section.title)}]`)
    for (const probe of section.probes) {
      const label = toAscii(probe.label).padEnd(labelWidth + 2, ' ')
      const status = toAscii(probe.status).padEnd(statusWidth + 2, ' ')
      lines.push(`${label}${status}${toAscii(probe.detail)}`)
    }
  }
  return lines.join('\n')
}
