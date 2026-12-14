import { WlDisplayError } from './protocol/enums'
import type { MessageSpec } from './protocol/tables'

export const WireConst = {
  HeaderBytes: 8,
  WordBytes: 4,
  FixedScale: 256,
  MaxStringBytes: 4096,
} as const

export class ProtocolError extends Error {
  readonly objectId: number
  readonly code: number

  constructor(objectId: number, code: number, message: string) {
    super(message)
    this.name = 'ProtocolError'
    this.objectId = objectId
    this.code = code
  }
}

export interface UntypedNewId {
  readonly interfaceName: string
  readonly version: number
  readonly id: number
}

export type DecodedArg = number | string | null | Uint8Array | UntypedNewId
export type EncodeArg = number | string | null | Uint8Array | UntypedNewId

export interface WireHeader {
  readonly objectId: number
  readonly opcode: number
  readonly size: number
}

const textDecoder = new TextDecoder('utf-8', { fatal: true })
const textEncoder = new TextEncoder()

export function align4(len: number): number {
  return (len + 3) & ~3
}

export function fixedToFloat(raw: number): number {
  return raw / WireConst.FixedScale
}

export function floatToFixed(value: number): number {
  return Math.round(value * WireConst.FixedScale) | 0
}

export function asInt(arg: DecodedArg | undefined): number {
  if (typeof arg !== 'number') throw new Error('expected int arg')
  return arg | 0
}

export function asUint(arg: DecodedArg | undefined): number {
  if (typeof arg !== 'number') throw new Error('expected uint arg')
  return arg >>> 0
}

export function asString(arg: DecodedArg | undefined): string {
  if (typeof arg !== 'string') throw new Error('expected string arg')
  return arg
}

export function asNullableString(arg: DecodedArg | undefined): string | null {
  if (arg === null) return null
  if (typeof arg !== 'string') throw new Error('expected nullable string arg')
  return arg
}

export function asArray(arg: DecodedArg | undefined): Uint8Array {
  if (!(arg instanceof Uint8Array)) throw new Error('expected array arg')
  return arg
}

export function asUntypedNewId(arg: DecodedArg | undefined): UntypedNewId {
  if (typeof arg !== 'object' || arg === null || arg instanceof Uint8Array) {
    throw new Error('expected untyped new_id arg')
  }
  return arg
}

interface ParsedSigToken {
  readonly code: string
  readonly allowNull: boolean
  readonly objectType: string | null
}

function parseSignature(spec: MessageSpec): ParsedSigToken[] {
  const sig = spec[2]
  const types = spec[3] ?? []
  const tokens: ParsedSigToken[] = []
  let typeIdx = 0
  let i = 0
  while (i < sig.length) {
    let allowNull = false
    if (sig[i] === '?') {
      allowNull = true
      i++
    }
    const code = sig[i]
    if (!code) break
    i++
    const isObj = code === 'o' || code === 'n'
    const objectType = isObj ? (types[typeIdx++] ?? null) : null
    tokens.push({ code, allowNull, objectType })
  }
  return tokens
}

function decodeStringAt(
  buf: Uint8Array,
  view: DataView,
  offset: number,
  end: number,
  allowNull: boolean,
  objectId: number,
): { value: string | null; next: number } {
  if (offset + WireConst.WordBytes > end) {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'truncated string length')
  }
  const len = view.getUint32(offset, true)
  const dataStart = offset + WireConst.WordBytes
  if (len === 0) {
    if (!allowNull) {
      throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'null string not allowed')
    }
    return { value: null, next: dataStart }
  }
  if (len > WireConst.MaxStringBytes) {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'string exceeds maximum length')
  }
  const padded = align4(len)
  if (dataStart + padded > end) {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'truncated string payload')
  }
  if (buf[dataStart + len - 1] !== 0) {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'string missing NUL terminator')
  }
  const slice = buf.subarray(dataStart, dataStart + len - 1)
  try {
    return { value: textDecoder.decode(slice), next: dataStart + padded }
  } catch {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'invalid UTF-8 string')
  }
}

function decodeArrayAt(
  buf: Uint8Array,
  view: DataView,
  offset: number,
  end: number,
  objectId: number,
): { value: Uint8Array; next: number } {
  if (offset + WireConst.WordBytes > end) {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'truncated array length')
  }
  const len = view.getUint32(offset, true)
  const dataStart = offset + WireConst.WordBytes
  const padded = align4(len)
  if (dataStart + padded > end) {
    throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'truncated array payload')
  }
  return {
    value: buf.slice(dataStart, dataStart + len),
    next: dataStart + padded,
  }
}

export class InboundQueue {
  readonly #maxBytes: number
  readonly #maxFds: number
  readonly #maxMessageBytes: number
  #chunks: Uint8Array[] = []
  #byteLength = 0
  #fds: number[] = []

  constructor(maxBytes: number, maxFds: number, maxMessageBytes: number) {
    this.#maxBytes = maxBytes
    this.#maxFds = maxFds
    this.#maxMessageBytes = maxMessageBytes
  }

  get byteLength(): number {
    return this.#byteLength
  }

  get fdCount(): number {
    return this.#fds.length
  }

  push(bytes: Uint8Array, fds: readonly number[] = []): boolean {
    if (this.#byteLength + bytes.byteLength > this.#maxBytes) return false
    if (this.#fds.length + fds.length > this.#maxFds) return false
    if (bytes.byteLength > 0) {
      this.#chunks.push(bytes.slice())
      this.#byteLength += bytes.byteLength
    }
    for (const fd of fds) this.#fds.push(fd)
    return true
  }

  peekHeader(): WireHeader | null {
    if (this.#byteLength < WireConst.HeaderBytes) return null
    const flat = this.#flattenPrefix(WireConst.HeaderBytes)
    const view = new DataView(flat.buffer, flat.byteOffset, flat.byteLength)
    const objectId = view.getUint32(0, true)
    const word1 = view.getUint32(4, true)
    const opcode = word1 & 0xffff
    const size = word1 >>> 16
    return { objectId, opcode, size }
  }

  validateHeader(header: WireHeader): void {
    if (header.size < WireConst.HeaderBytes || (header.size & 3) !== 0) {
      throw new ProtocolError(
        header.objectId,
        WlDisplayError.InvalidMethod,
        `invalid message size ${header.size}`,
      )
    }
    if (header.size > this.#maxMessageBytes) {
      throw new ProtocolError(
        header.objectId,
        WlDisplayError.InvalidMethod,
        `message size ${header.size} exceeds limit`,
      )
    }
  }

  hasMessage(size: number): boolean {
    return this.#byteLength >= size
  }

  consumeAndDecode(header: WireHeader, spec: MessageSpec): DecodedArg[] {
    const raw = this.#takeBytes(header.size)
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const tokens = parseSignature(spec)
    const args: DecodedArg[] = []
    let offset: number = WireConst.HeaderBytes
    const end = header.size

    for (const token of tokens) {
      const result = this.#decodeToken(raw, view, offset, end, token, header.objectId)
      args.push(result.value)
      offset = result.next
    }
    if (offset !== end) {
      throw new ProtocolError(
        header.objectId,
        WlDisplayError.InvalidMethod,
        `trailing bytes in ${spec[0]} (read ${offset}, size ${end})`,
      )
    }
    return args
  }

  drainRemainingFds(): number[] {
    const out = this.#fds
    this.#fds = []
    this.#chunks = []
    this.#byteLength = 0
    return out
  }

  #decodeToken(
    raw: Uint8Array,
    view: DataView,
    offset: number,
    end: number,
    token: ParsedSigToken,
    objectId: number,
  ): { value: DecodedArg; next: number } {
    if (token.code === 'h') {
      const fd = this.#fds.shift()
      if (fd === undefined) {
        throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'missing expected fd')
      }
      return { value: fd, next: offset }
    }
    if (token.code === 's') {
      return decodeStringAt(raw, view, offset, end, token.allowNull, objectId)
    }
    if (token.code === 'a') {
      return decodeArrayAt(raw, view, offset, end, objectId)
    }
    if (token.code === 'n' && token.objectType === null) {
      return this.#decodeUntypedNewId(raw, view, offset, end, objectId)
    }
    if (offset + WireConst.WordBytes > end) {
      throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'truncated scalar argument')
    }
    const next = offset + WireConst.WordBytes
    if (token.code === 'i' || token.code === 'f') {
      return { value: view.getInt32(offset, true), next }
    }
    const val = view.getUint32(offset, true)
    if (token.code === 'o' && val === 0 && !token.allowNull) {
      throw new ProtocolError(objectId, WlDisplayError.InvalidObject, 'null object not allowed')
    }
    return { value: val, next }
  }

  #decodeUntypedNewId(
    raw: Uint8Array,
    view: DataView,
    offset: number,
    end: number,
    objectId: number,
  ): { value: UntypedNewId; next: number } {
    const ifaceStr = decodeStringAt(raw, view, offset, end, false, objectId)
    const verOff = ifaceStr.next
    if (verOff + 8 > end || ifaceStr.value === null) {
      throw new ProtocolError(objectId, WlDisplayError.InvalidMethod, 'truncated untyped new_id')
    }
    const version = view.getUint32(verOff, true)
    const id = view.getUint32(verOff + 4, true)
    return {
      value: { interfaceName: ifaceStr.value, version, id },
      next: verOff + 8,
    }
  }

  #flattenPrefix(bytesNeeded: number): Uint8Array {
    const first = this.#chunks[0]
    if (first && first.byteLength >= bytesNeeded) {
      return first.subarray(0, bytesNeeded)
    }
    const out = new Uint8Array(bytesNeeded)
    let copied = 0
    for (const chunk of this.#chunks) {
      const take = Math.min(chunk.byteLength, bytesNeeded - copied)
      out.set(chunk.subarray(0, take), copied)
      copied += take
      if (copied === bytesNeeded) break
    }
    return out
  }

  #takeBytes(bytesNeeded: number): Uint8Array {
    const out = new Uint8Array(bytesNeeded)
    let copied = 0
    while (copied < bytesNeeded) {
      const chunk = this.#chunks[0]
      if (!chunk) break
      const remain = bytesNeeded - copied
      if (chunk.byteLength <= remain) {
        out.set(chunk, copied)
        copied += chunk.byteLength
        this.#chunks.shift()
      } else {
        out.set(chunk.subarray(0, remain), copied)
        this.#chunks[0] = chunk.subarray(remain)
        copied += remain
      }
    }
    this.#byteLength -= copied
    return out
  }
}

interface EncodedPart {
  readonly kind: 'word' | 'string' | 'array'
  readonly word?: number
  readonly signed?: boolean
  readonly bytes?: Uint8Array
}

function measureAndStageParts(
  tokens: readonly ParsedSigToken[],
  args: readonly EncodeArg[],
): { byteLength: number; parts: EncodedPart[]; fds: number[] } {
  if (tokens.length !== args.length) {
    throw new Error(`arg count mismatch: expected ${tokens.length}, got ${args.length}`)
  }
  const parts: EncodedPart[] = []
  const fds: number[] = []
  let byteLength: number = WireConst.HeaderBytes

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    const arg = args[i]!
    byteLength += stageOneArg(token, arg, parts, fds)
  }
  return { byteLength, parts, fds }
}

function stageOneArg(
  token: ParsedSigToken,
  arg: EncodeArg,
  parts: EncodedPart[],
  fds: number[],
): number {
  if (token.code === 'h') {
    fds.push(asUint(arg))
    return 0
  }
  if (token.code === 's') {
    if (arg === null) {
      parts.push({ kind: 'word', word: 0 })
      return WireConst.WordBytes
    }
    const encoded = textEncoder.encode(asString(arg))
    const lenWithNul = encoded.byteLength + 1
    parts.push({ kind: 'string', bytes: encoded })
    return WireConst.WordBytes + align4(lenWithNul)
  }
  if (token.code === 'a') {
    const arr = asArray(arg)
    parts.push({ kind: 'array', bytes: arr })
    return WireConst.WordBytes + align4(arr.byteLength)
  }
  if (token.code === 'n' && token.objectType === null) {
    const untyped = asUntypedNewId(arg)
    const encoded = textEncoder.encode(untyped.interfaceName)
    parts.push({ kind: 'string', bytes: encoded })
    parts.push({ kind: 'word', word: untyped.version >>> 0 })
    parts.push({ kind: 'word', word: untyped.id >>> 0 })
    return WireConst.WordBytes + align4(encoded.byteLength + 1) + 8
  }
  if (token.code === 'i' || token.code === 'f') {
    parts.push({ kind: 'word', word: asInt(arg), signed: true })
    return WireConst.WordBytes
  }
  parts.push({ kind: 'word', word: asUint(arg) })
  return WireConst.WordBytes
}

export function encodeMessage(
  objectId: number,
  opcode: number,
  spec: MessageSpec,
  args: readonly EncodeArg[] = [],
): { bytes: Uint8Array; fds: number[] } {
  const tokens = parseSignature(spec)
  const { byteLength, parts, fds } = measureAndStageParts(tokens, args)
  if (byteLength > 0xffff) {
    throw new Error(`encoded message ${spec[0]} exceeds 65535 bytes`)
  }
  const out = new Uint8Array(byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, objectId >>> 0, true)
  view.setUint32(4, ((byteLength << 16) | (opcode & 0xffff)) >>> 0, true)

  let offset: number = WireConst.HeaderBytes
  for (const part of parts) {
    offset = writePart(out, view, offset, part)
  }
  return { bytes: out, fds }
}

function writePart(out: Uint8Array, view: DataView, offset: number, part: EncodedPart): number {
  if (part.kind === 'word') {
    if (part.signed) {
      view.setInt32(offset, part.word ?? 0, true)
    } else {
      view.setUint32(offset, (part.word ?? 0) >>> 0, true)
    }
    return offset + WireConst.WordBytes
  }
  const bytes = part.bytes!
  if (part.kind === 'string') {
    const lenWithNul = bytes.byteLength + 1
    view.setUint32(offset, lenWithNul, true)
    out.set(bytes, offset + WireConst.WordBytes)
    return offset + WireConst.WordBytes + align4(lenWithNul)
  }
  view.setUint32(offset, bytes.byteLength, true)
  out.set(bytes, offset + WireConst.WordBytes)
  return offset + WireConst.WordBytes + align4(bytes.byteLength)
}
