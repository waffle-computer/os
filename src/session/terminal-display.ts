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

/** The parser needs more input before it can save its state. */
export const CAPTURE_DEFERRED = Symbol('capture deferred')

export interface LocalDisplay extends ByteOutput {
  /** Effective grid, never a request for the PTY to resize. */
  applySize(size: TerminalGeometry): void | Promise<void>
  /** Check the actual grid synchronously. Decline unavailable state with undefined. */
  serialize(expected: TerminalGeometry): Uint8Array | typeof CAPTURE_DEFERRED | undefined
}

export interface MirrorDisplay {
  /** A start replaces the parser. Its signal lasts until the next start or revocation. */
  frame(frame: TerminalFrame, signal: AbortSignal): void | Promise<void>
}

export type TerminalDisplay = LocalDisplay & MirrorDisplay
