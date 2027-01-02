import type { TerminalFrame, TerminalPosition } from '@waffle-os/runtime/workspaces'

export type TerminalGeometry = Pick<TerminalPosition, 'cols' | 'rows'>
export const INITIAL_GRID: TerminalGeometry = { cols: 80, rows: 24 }

const MAX_DIMENSION = 0xffff
export const validDimension = (value: number) =>
  Number.isInteger(value) && value > 0 && value <= MAX_DIMENSION

/** Acknowledgement means parsing finished. Painting may happen later. */
export interface ByteOutput {
  write(bytes: Uint8Array): void | Promise<void>
}

/** A null result keeps the request alive until the parser consumes more bytes. */
export const CAPTURE_DEFERRED = null

export interface LocalDisplay extends ByteOutput {
  /** Effective grid, never a request for the PTY to resize. */
  applySize(size: TerminalGeometry): void | Promise<void>
  /** Check the actual grid synchronously. Return null to defer or undefined to decline. */
  serialize(expected: TerminalGeometry): Uint8Array | null | undefined
}

export interface MirrorDisplay {
  /** A start replaces the parser. Its signal lasts until the next start or revocation. */
  frame(frame: TerminalFrame, signal: AbortSignal): void | Promise<void>
  /** Clean EOF only. Input has ended. Release the last picture promptly on abort. */
  finish?(signal: AbortSignal): void | Promise<void>
}

export type TerminalDisplay = LocalDisplay & MirrorDisplay
