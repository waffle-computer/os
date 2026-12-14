import { WlDisplayError } from './protocol/enums'
import { ProtocolError } from './wire'

export const ObjectIdRange = {
  DisplayId: 1,
  ClientMin: 1,
  ClientMax: 0xfeffffff,
  ServerMin: 0xff000000,
  ServerMax: 0xffffffff,
} as const

export interface ProtocolObject<T = unknown> {
  readonly id: number
  readonly iface: string
  readonly version: number
  readonly data: T
}

export class ObjectRegistry {
  readonly #maxObjects: number
  readonly #live = new Map<number, ProtocolObject>()
  readonly #zombies = new Set<number>()
  #nextServerId: number = ObjectIdRange.ServerMin

  constructor(maxObjects: number) {
    this.#maxObjects = maxObjects
  }

  get size(): number {
    return this.#live.size
  }

  isClientId(id: number): boolean {
    return id >= ObjectIdRange.ClientMin && id <= ObjectIdRange.ClientMax
  }

  isServerId(id: number): boolean {
    return id >= ObjectIdRange.ServerMin && id <= ObjectIdRange.ServerMax
  }

  isZombie(id: number): boolean {
    return this.#zombies.has(id)
  }

  get(id: number): ProtocolObject | undefined {
    return this.#live.get(id)
  }

  require<T>(id: number, expectedIface: string, callerObjectId: number): ProtocolObject<T> {
    const obj = this.#live.get(id)
    if (!obj) {
      throw new ProtocolError(
        callerObjectId,
        WlDisplayError.InvalidObject,
        `unknown object ${id} (expected ${expectedIface})`,
      )
    }
    if (obj.iface !== expectedIface) {
      throw new ProtocolError(
        callerObjectId,
        WlDisplayError.InvalidObject,
        `object ${id} is ${obj.iface}, expected ${expectedIface}`,
      )
    }
    return obj as ProtocolObject<T>
  }

  registerClient<T>(
    id: number,
    iface: string,
    version: number,
    data: T,
    callerObjectId: number,
  ): ProtocolObject<T> {
    if (!this.isClientId(id)) {
      throw new ProtocolError(
        callerObjectId,
        WlDisplayError.InvalidObject,
        `invalid client new_id ${id}`,
      )
    }
    if (this.#live.has(id)) {
      throw new ProtocolError(
        callerObjectId,
        WlDisplayError.InvalidObject,
        `object id ${id} is already in use`,
      )
    }
    if (this.#live.size >= this.#maxObjects) {
      throw new ProtocolError(
        callerObjectId,
        WlDisplayError.NoMemory,
        `object quota ${this.#maxObjects} exceeded`,
      )
    }
    this.#zombies.delete(id)
    const obj: ProtocolObject<T> = { id, iface, version, data }
    this.#live.set(id, obj)
    return obj
  }

  allocateServer<T>(iface: string, version: number, data: T): ProtocolObject<T> {
    if (this.#live.size >= this.#maxObjects) {
      throw new ProtocolError(
        ObjectIdRange.DisplayId,
        WlDisplayError.NoMemory,
        `object quota ${this.#maxObjects} exceeded`,
      )
    }
    const start = this.#nextServerId
    let candidate = start
    while (this.#live.has(candidate)) {
      candidate = candidate >= ObjectIdRange.ServerMax ? ObjectIdRange.ServerMin : candidate + 1
      if (candidate === start) {
        throw new ProtocolError(
          ObjectIdRange.DisplayId,
          WlDisplayError.NoMemory,
          'server object id space exhausted',
        )
      }
    }
    this.#nextServerId =
      candidate >= ObjectIdRange.ServerMax ? ObjectIdRange.ServerMin : candidate + 1
    this.#zombies.delete(candidate)
    const obj: ProtocolObject<T> = { id: candidate, iface, version, data }
    this.#live.set(candidate, obj)
    return obj
  }

  destroy(id: number, markZombie = false): ProtocolObject | undefined {
    const obj = this.#live.get(id)
    if (!obj) return undefined
    this.#live.delete(id)
    if (markZombie) {
      this.#zombies.add(id)
    }
    return obj
  }

  clearZombie(id: number): void {
    this.#zombies.delete(id)
  }

  values(): IterableIterator<ProtocolObject> {
    return this.#live.values()
  }

  clear(): void {
    this.#live.clear()
    this.#zombies.clear()
  }
}
