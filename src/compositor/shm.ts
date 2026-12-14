import type { CommittedBufferSnapshot } from './ports'
import { WlDisplayError, WlShmError, WlShmFormat } from './protocol/enums'
import { ProtocolError } from './wire'

const BYTES_PER_PIXEL = 4

export function isSupportedShmFormat(format: number): boolean {
  return format === WlShmFormat.Argb8888 || format === WlShmFormat.Xrgb8888
}

export interface ShmPool {
  readonly id: number
  readonly fdHandle: number
  size: number
  destroyed: boolean
  liveBuffers: number
  fdClosed: boolean
}

export interface ShmBuffer {
  readonly id: number
  readonly pool: ShmPool
  readonly offset: number
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly format: number
  destroyed: boolean
  busyCount: number
}

export interface ShmHostCallbacks {
  closeFd(handle: number): void
  sendBufferRelease(bufferId: number): void
}

export class ShmManager {
  readonly #maxPools: number
  readonly #maxBuffers: number
  readonly #callbacks: ShmHostCallbacks
  readonly #pools = new Map<number, ShmPool>()
  readonly #buffers = new Map<number, ShmBuffer>()

  constructor(maxPools: number, maxBuffers: number, callbacks: ShmHostCallbacks) {
    this.#maxPools = maxPools
    this.#maxBuffers = maxBuffers
    this.#callbacks = callbacks
  }

  get poolCount(): number {
    return this.#pools.size
  }

  get bufferCount(): number {
    return this.#buffers.size
  }

  getBuffer(id: number): ShmBuffer | undefined {
    return this.#buffers.get(id)
  }

  createPool(id: number, fdHandle: number, size: number, shmObjectId: number): ShmPool {
    if (size <= 0) {
      this.#callbacks.closeFd(fdHandle)
      throw new ProtocolError(shmObjectId, WlShmError.InvalidStride, `invalid pool size ${size}`)
    }
    if (this.#pools.size >= this.#maxPools) {
      this.#callbacks.closeFd(fdHandle)
      throw new ProtocolError(shmObjectId, WlDisplayError.NoMemory, 'shm pool quota exceeded')
    }
    const pool: ShmPool = {
      id,
      fdHandle,
      size,
      destroyed: false,
      liveBuffers: 0,
      fdClosed: false,
    }
    this.#pools.set(id, pool)
    return pool
  }

  resizePool(pool: ShmPool, newSize: number): void {
    if (newSize < pool.size) {
      throw new ProtocolError(
        pool.id,
        WlShmError.InvalidStride,
        `cannot shrink shm pool from ${pool.size} to ${newSize}`,
      )
    }
    pool.size = newSize
  }

  destroyPool(pool: ShmPool): void {
    if (pool.destroyed) return
    pool.destroyed = true
    this.#pools.delete(pool.id)
    this.#maybeClosePoolFd(pool)
  }

  createBuffer(
    id: number,
    pool: ShmPool,
    offset: number,
    width: number,
    height: number,
    stride: number,
    format: number,
  ): ShmBuffer {
    if (!isSupportedShmFormat(format)) {
      throw new ProtocolError(pool.id, WlShmError.InvalidFormat, `unsupported shm format ${format}`)
    }
    if (offset < 0 || width <= 0 || height <= 0 || stride <= 0) {
      throw new ProtocolError(pool.id, WlShmError.InvalidStride, 'invalid buffer dimensions')
    }
    const minStride = width * BYTES_PER_PIXEL
    if (!Number.isSafeInteger(minStride) || stride < minStride) {
      throw new ProtocolError(
        pool.id,
        WlShmError.InvalidStride,
        `stride ${stride} smaller than row width ${minStride}`,
      )
    }
    const byteSize = stride * height
    const endOffset = offset + byteSize
    if (
      !Number.isSafeInteger(byteSize) ||
      !Number.isSafeInteger(endOffset) ||
      endOffset > pool.size
    ) {
      throw new ProtocolError(
        pool.id,
        WlShmError.InvalidStride,
        `buffer range [${offset}, ${endOffset}) exceeds pool size ${pool.size}`,
      )
    }
    if (this.#buffers.size >= this.#maxBuffers) {
      throw new ProtocolError(pool.id, WlDisplayError.NoMemory, 'shm buffer quota exceeded')
    }
    const buffer: ShmBuffer = {
      id,
      pool,
      offset,
      width,
      height,
      stride,
      format,
      destroyed: false,
      busyCount: 0,
    }
    pool.liveBuffers++
    this.#buffers.set(id, buffer)
    return buffer
  }

  destroyBuffer(buffer: ShmBuffer): void {
    if (buffer.destroyed) return
    buffer.destroyed = true
    this.#buffers.delete(buffer.id)
    if (buffer.busyCount === 0) {
      this.#decrementPoolRef(buffer.pool)
    }
  }

  acquireBuffer(buffer: ShmBuffer): void {
    buffer.busyCount++
  }

  releaseBuffer(buffer: ShmBuffer): void {
    if (buffer.busyCount <= 0) return
    buffer.busyCount--
    if (buffer.busyCount > 0) return
    if (buffer.destroyed) {
      this.#decrementPoolRef(buffer.pool)
      return
    }
    this.#callbacks.sendBufferRelease(buffer.id)
  }

  snapshotBuffer(buffer: ShmBuffer): CommittedBufferSnapshot {
    return {
      bufferId: buffer.id,
      fdHandle: buffer.pool.fdHandle,
      offset: buffer.offset,
      width: buffer.width,
      height: buffer.height,
      stride: buffer.stride,
      format: buffer.format,
    }
  }

  disposeAll(): void {
    const poolsToClose = new Set<ShmPool>()
    for (const pool of this.#pools.values()) poolsToClose.add(pool)
    for (const buffer of this.#buffers.values()) {
      buffer.destroyed = true
      buffer.busyCount = 0
      poolsToClose.add(buffer.pool)
    }
    this.#pools.clear()
    this.#buffers.clear()
    for (const pool of poolsToClose) {
      pool.destroyed = true
      pool.liveBuffers = 0
      this.#maybeClosePoolFd(pool)
    }
  }

  #decrementPoolRef(pool: ShmPool): void {
    if (pool.liveBuffers > 0) pool.liveBuffers--
    this.#maybeClosePoolFd(pool)
  }

  #maybeClosePoolFd(pool: ShmPool): void {
    if (pool.fdClosed || !pool.destroyed || pool.liveBuffers > 0) return
    pool.fdClosed = true
    this.#callbacks.closeFd(pool.fdHandle)
  }
}
