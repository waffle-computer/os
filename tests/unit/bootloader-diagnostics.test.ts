import { describe, expect, spyOn, test } from 'bun:test'
import {
  ProbeGroup,
  ProbeStatus,
  type DiagnosticProbe,
  type DiagnosticsReport,
  type FirmwareInfo,
} from '../../src/bootloader/contract'
import {
  formatDiagnosticsReport,
  runDiagnostics,
  withTimeout,
  type DiagnosticsEnv,
} from '../../src/bootloader/diagnostics'

const FIRMWARE: FirmwareInfo = {
  runtimeVersion: '0.0.207',
  ghosttyVersion: '0.3.46',
  releaseTag: 'programs-v0.0.42',
  hostInterface: 8,
  familyCount: 14,
}

const FIXED_DATE = new Date('2026-12-20T19:45:00.000Z')
const STAMPED_BUILD_ID = '9f3a2c1d'.repeat(8)
const DEFAULT_ADAPTER = {
  info: { vendor: 'nvidia', architecture: 'ampere' },
  features: { size: 12 },
  limits: { maxTextureDimension2D: 16384, maxBufferSize: 256 * 1024 * 1024 },
}
const DEFAULT_ESTIMATE = {
  usage: Math.round(14.2 * 1024 * 1024),
  quota: 120 * 1024 * 1024 * 1024,
}

function findProbe(report: DiagnosticsReport, label: string): DiagnosticProbe {
  for (const section of report.sections) {
    const match = section.probes.find((probe) => probe.label === label)
    if (match) return match
  }
  throw new Error(`Missing probe: ${label}`)
}

function healthyEnv(overrides: Partial<DiagnosticsEnv> = {}): DiagnosticsEnv {
  return {
    isSecureContext: true,
    isTopLevel: true,
    crossOriginIsolated: true,
    hasSharedArrayBuffer: true,
    hasAtomicsWaitAsync: true,
    hasWebAssembly: true,
    hasWorker: true,
    gpu: {
      getPreferredCanvasFormat: () => 'bgra8unorm',
      requestAdapter: async () => DEFAULT_ADAPTER,
    },
    storage: {
      getDirectory: async () => ({}),
      estimate: async () => DEFAULT_ESTIMATE,
      persisted: async () => false,
    },
    locks: {
      request: () => {
        throw new Error('locks.request must never be invoked during diagnostics')
      },
    },
    hardwareConcurrency: 8,
    maxTouchPoints: 0,
    viewport: { width: 1280, height: 800, devicePixelRatio: 2 },
    coarsePointer: false,
    reducedMotion: false,
    userAgent: 'Mozilla/5.0\n(X11;\tLinux x86_64)   TestBrowser/1.0',
    buildId: STAMPED_BUILD_ID,
    now: () => FIXED_DATE,
    timeoutMs: 50,
    ...overrides,
  }
}

describe('runDiagnostics', () => {
  test('reports all healthy read-only probes without mutating OPFS, WebGPU device, or Web Locks', async () => {
    const requestDevice = spyOn(
      {
        requestDevice: () => {
          throw new Error('must not allocate GPUDevice')
        },
      },
      'requestDevice',
    )
    const opfsHandle = {
      getFileHandle: spyOn({ fn: () => {} }, 'fn'),
      getDirectoryHandle: spyOn({ fn: () => {} }, 'fn'),
      removeEntry: spyOn({ fn: () => {} }, 'fn'),
      keys: spyOn({ fn: () => {} }, 'fn'),
      entries: spyOn({ fn: () => {} }, 'fn'),
    }
    const locksRequest = spyOn({ fn: () => {} }, 'fn')
    const locksQuery = spyOn({ fn: () => {} }, 'fn')

    const report = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        gpu: {
          getPreferredCanvasFormat: () => 'bgra8unorm',
          requestAdapter: async () => ({ ...DEFAULT_ADAPTER, requestDevice }) as never,
        },
        storage: {
          getDirectory: async () => opfsHandle,
          estimate: async () => DEFAULT_ESTIMATE,
          persisted: async () => true,
        },
        locks: {
          request: locksRequest,
          query: locksQuery,
        } as never,
      }),
    )

    expect(report.timestamp).toBe('2026-12-20T19:45:00.000Z')
    expect(report.sections.map((section) => section.title)).toEqual([
      ProbeGroup.Capabilities,
      ProbeGroup.Graphics,
      ProbeGroup.Storage,
      ProbeGroup.Build,
    ])

    expect(findProbe(report, 'Secure context')).toEqual({
      label: 'Secure context',
      status: ProbeStatus.Pass,
      detail: 'secure · top-level',
    })
    expect(findProbe(report, 'Cross-origin isolated')).toEqual({
      label: 'Cross-origin isolated',
      status: ProbeStatus.Pass,
      detail: 'COOP + COEP active',
    })
    expect(findProbe(report, 'SharedArrayBuffer').status).toBe(ProbeStatus.Pass)
    expect(findProbe(report, 'Atomics.waitAsync').status).toBe(ProbeStatus.Pass)
    expect(findProbe(report, 'WebAssembly & Workers').status).toBe(ProbeStatus.Pass)
    expect(findProbe(report, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Pass,
      detail: 'nvidia · ampere · bgra8unorm · 12 features · max2D 16384 · maxBuf 256.0 MiB',
    })
    expect(findProbe(report, 'OPFS root')).toEqual({
      label: 'OPFS root',
      status: ProbeStatus.Pass,
      detail: 'accessible',
    })
    expect(findProbe(report, 'Storage estimate')).toEqual({
      label: 'Storage estimate',
      status: ProbeStatus.Info,
      detail: '14.2 MiB / 120.0 GiB',
    })
    expect(findProbe(report, 'Persistent storage')).toEqual({
      label: 'Persistent storage',
      status: ProbeStatus.Info,
      detail: 'yes',
    })
    expect(findProbe(report, 'Web Locks API')).toEqual({
      label: 'Web Locks API',
      status: ProbeStatus.Pass,
      detail: 'available (not acquired)',
    })
    expect(findProbe(report, 'Runtime / Ghostty').detail).toBe('0.0.207 / 0.3.46')
    expect(findProbe(report, 'Programs release').detail).toBe(
      'programs-v0.0.42 (ABI 8, 14 families)',
    )
    expect(findProbe(report, 'Build ID').detail).toBe(STAMPED_BUILD_ID)
    expect(findProbe(report, 'Hardware / Viewport').detail).toBe(
      '8 cores · 1280x800 @2x · 0 touch · fine pointer · motion normal',
    )
    expect(findProbe(report, 'User agent').detail).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) TestBrowser/1.0',
    )

    expect(requestDevice).not.toHaveBeenCalled()
    expect(opfsHandle.getFileHandle).not.toHaveBeenCalled()
    expect(opfsHandle.getDirectoryHandle).not.toHaveBeenCalled()
    expect(opfsHandle.removeEntry).not.toHaveBeenCalled()
    expect(opfsHandle.keys).not.toHaveBeenCalled()
    expect(opfsHandle.entries).not.toHaveBeenCalled()
    expect(locksRequest).not.toHaveBeenCalled()
    expect(locksQuery).not.toHaveBeenCalled()
  })

  test('handles missing navigator.gpu, null adapter, and rejected requestAdapter cleanly', async () => {
    const missing = await runDiagnostics(FIRMWARE, undefined, healthyEnv({ gpu: undefined }))
    expect(findProbe(missing, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Fallback,
      detail: 'unavailable (2D canvas fallback)',
    })

    const noAdapter = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({ gpu: { requestAdapter: async () => null } }),
    )
    expect(findProbe(noAdapter, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Fallback,
      detail: 'no adapter (2D canvas fallback)',
    })

    const rejected = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        gpu: {
          requestAdapter: async () => {
            const err = new Error('GPU process crashed')
            err.name = 'OperationError'
            throw err
          },
        },
      }),
    )
    expect(findProbe(rejected, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Fallback,
      detail: 'OperationError (2D canvas fallback)',
    })
  })

  test('guards throwing getPreferredCanvasFormat and empty adapter.info fields without leading dots', async () => {
    const emptyWithFormat = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        gpu: {
          getPreferredCanvasFormat: () => 'bgra8unorm',
          requestAdapter: async () => ({
            info: { vendor: '', architecture: '   ', device: '', description: '' },
          }),
        },
      }),
    )
    expect(findProbe(emptyWithFormat, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Pass,
      detail: 'bgra8unorm',
    })

    const throwingFormat = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        gpu: {
          getPreferredCanvasFormat: () => {
            throw new TypeError('Stub has no canvas format')
          },
          requestAdapter: async () => ({
            info: { vendor: '', architecture: '' },
          }),
        },
      }),
    )
    expect(findProbe(throwingFormat, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Pass,
      detail: 'adapter available',
    })
  })

  test('handles undefined navigator.storage, denied OPFS, missing locks, missing build ID, and degraded capabilities', async () => {
    const noStorage = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        isSecureContext: false,
        isTopLevel: false,
        crossOriginIsolated: false,
        hasSharedArrayBuffer: false,
        hasAtomicsWaitAsync: false,
        hasWebAssembly: true,
        hasWorker: false,
        storage: undefined,
        locks: undefined,
        buildId: null,
      }),
    )

    expect(findProbe(noStorage, 'Secure context')).toEqual({
      label: 'Secure context',
      status: ProbeStatus.Fail,
      detail: 'insecure · embedded',
    })
    expect(findProbe(noStorage, 'Cross-origin isolated').status).toBe(ProbeStatus.Fail)
    expect(findProbe(noStorage, 'SharedArrayBuffer').status).toBe(ProbeStatus.Fail)
    expect(findProbe(noStorage, 'Atomics.waitAsync')).toEqual({
      label: 'Atomics.waitAsync',
      status: ProbeStatus.Warn,
      detail: 'unavailable (sync fallback)',
    })
    expect(findProbe(noStorage, 'WebAssembly & Workers')).toEqual({
      label: 'WebAssembly & Workers',
      status: ProbeStatus.Fail,
      detail: 'Worker unavailable',
    })
    expect(findProbe(noStorage, 'OPFS root')).toEqual({
      label: 'OPFS root',
      status: ProbeStatus.Fail,
      detail: 'unavailable',
    })
    expect(findProbe(noStorage, 'Storage estimate').detail).toBe('unavailable')
    expect(findProbe(noStorage, 'Persistent storage').detail).toBe('unknown')
    expect(findProbe(noStorage, 'Web Locks API')).toEqual({
      label: 'Web Locks API',
      status: ProbeStatus.Fail,
      detail: 'unavailable',
    })
    expect(findProbe(noStorage, 'Build ID').detail).toBe('dev')

    const denied = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        storage: {
          getDirectory: async () => {
            const err = new Error('Private browsing denies OPFS at /secret/path')
            err.name = 'SecurityError'
            throw err
          },
          estimate: async () => {
            throw new Error('denied')
          },
          persisted: async () => {
            throw new Error('denied')
          },
        },
      }),
    )
    expect(findProbe(denied, 'OPFS root')).toEqual({
      label: 'OPFS root',
      status: ProbeStatus.Fail,
      detail: 'SecurityError',
    })
    expect(findProbe(denied, 'Persistent storage').detail).toBe('unknown')
  })

  test('bounds hung async probes with timeoutMs and clears timers on settlement', async () => {
    const never = () => new Promise<never>(() => {})
    const report = await runDiagnostics(
      FIRMWARE,
      undefined,
      healthyEnv({
        timeoutMs: 25,
        gpu: {
          getPreferredCanvasFormat: () => 'bgra8unorm',
          requestAdapter: never,
        },
        storage: {
          getDirectory: never,
          estimate: never,
          persisted: never,
        },
      }),
    )

    expect(findProbe(report, 'WebGPU')).toEqual({
      label: 'WebGPU',
      status: ProbeStatus.Fallback,
      detail: 'timed out (2D canvas fallback)',
    })
    expect(findProbe(report, 'OPFS root')).toEqual({
      label: 'OPFS root',
      status: ProbeStatus.Fail,
      detail: 'timed out',
    })
    expect(findProbe(report, 'Storage estimate').detail).toBe('timed out')
    expect(findProbe(report, 'Persistent storage').detail).toBe('unknown')

    using clearSpy = spyOn(globalThis, 'clearTimeout')
    const resolved = await withTimeout(async () => 'ok', 1000)
    expect(resolved).toBe('ok')
    expect(clearSpy).toHaveBeenCalled()
  })

  test('keeps an independent browser AbortError from getDirectory local to OPFS while signal is live', async () => {
    const controller = new AbortController()
    const report = await runDiagnostics(
      FIRMWARE,
      controller.signal,
      healthyEnv({
        storage: {
          getDirectory: async () => {
            throw new DOMException('request aborted', 'AbortError')
          },
          estimate: async () => DEFAULT_ESTIMATE,
          persisted: async () => false,
        },
      }),
    )

    expect(findProbe(report, 'OPFS root')).toEqual({
      label: 'OPFS root',
      status: ProbeStatus.Fail,
      detail: 'AbortError',
    })
    expect(findProbe(report, 'Secure context').status).toBe(ProbeStatus.Pass)
    expect(findProbe(report, 'WebGPU').status).toBe(ProbeStatus.Pass)
    expect(findProbe(report, 'Storage estimate').detail).toBe('14.2 MiB / 120.0 GiB')
    expect(findProbe(report, 'Web Locks API').status).toBe(ProbeStatus.Pass)

    const formatted = formatDiagnosticsReport(report)
    expect(formatted).toContain('OPFS root')
    expect(formatted).toContain('AbortError')
  })

  test('cancels in-flight probes cleanly on AbortSignal without unhandled rejections', async () => {
    const controller = new AbortController()
    const deferred = Promise.withResolvers<never>()
    const pending = runDiagnostics(
      FIRMWARE,
      controller.signal,
      healthyEnv({
        timeoutMs: 5_000,
        gpu: { requestAdapter: () => deferred.promise },
        storage: {
          getDirectory: () => deferred.promise,
          estimate: () => deferred.promise,
          persisted: () => deferred.promise,
        },
      }),
    )
    controller.abort()
    await expect(pending).rejects.toThrow()
    // Rejecting the abandoned inner promise after abort must not cause an unhandled rejection.
    deferred.reject(new Error('late rejection'))
    await Promise.resolve()
  })

  test('formatDiagnosticsReport outputs clean aligned pure ASCII with zero URLs, query strings, cookies, or guest paths', async () => {
    const report = await runDiagnostics(FIRMWARE, undefined, healthyEnv())
    const text = formatDiagnosticsReport(report)
    expect(text).toMatch(/^[\n\x20-\x7e]+$/)
    expect(text).toContain('WAFFLE OS DIAGNOSTICS')
    expect(text).toContain('Timestamp: 2026-12-20T19:45:00.000Z')
    expect(text).toContain('[CAPABILITIES]')
    expect(text).toContain('[GRAPHICS]')
    expect(text).toContain('[STORAGE & LOCKS (READ-ONLY)]')
    expect(text).toContain('[BUILD & ENVIRONMENT]')
    expect(text).toContain('Secure context')
    expect(text).toContain('14.2 MiB / 120.0 GiB')
    expect(text).toContain('programs-v0.0.42 (ABI 8, 14 families)')
    expect(text).not.toContain('http://')
    expect(text).not.toContain('https://')
    expect(text).not.toContain('?boot=')
    expect(text).not.toContain('/home/user')
    expect(text).not.toContain('cookie')
  })
})
