import type { Page } from '@playwright/test'
import type { TerminalFrame, TerminalPosition } from '@waffle-os/runtime/workspaces'

interface Start extends TerminalPosition {
  format?: string
  size: number
}

interface Observation {
  starts: Start[]
  cuts: number
  completed: number
  latest?: TerminalPosition
  errors: string[]
}

declare global {
  interface Window {
    replayFrames: Observation
  }
}

/** Installed on the follower before navigation. Keep metadata only, without taking a second reader. */
export function observeFrames() {
  const observation: Observation = { starts: [], cuts: 0, completed: 0, errors: [] }
  let starting = false
  let next = 0
  let reader: object | undefined
  function observe(source: object, frame: TerminalFrame) {
    reader ??= source
    if (reader !== source) observation.errors.push('Console reader replaced')
    const { at, generation, cols, rows, state, format, isCut, bytes } = frame
    const position = { at, generation, cols, rows }
    const previous = observation.latest
    if (typeof frame.isCurrent !== 'boolean') throw new Error('Missing TerminalFrame.isCurrent')
    if (isCut || state !== undefined) starting = true
    if (starting && frame.isCurrent) {
      starting = false
      observation.completed++
    }
    if (isCut) observation.cuts++
    else if (state !== undefined)
      observation.starts.push({ ...position, format, size: state.byteLength })
    else if (!previous || at !== next) observation.errors.push('Noncontiguous output at ' + at)
    else if (
      generation === previous.generation &&
      (cols !== previous.cols || rows !== previous.rows)
    )
      observation.errors.push('Grid changed within generation ' + generation)
    else if (generation < previous.generation || generation > previous.generation + 1)
      observation.errors.push('Unordered generation ' + generation)
    observation.latest = position
    next = at + bytes.byteLength
  }
  const prototype = ReadableStreamDefaultReader.prototype
  prototype.read = new Proxy(prototype.read, {
    async apply(method, source: object) {
      const result = await method.call(source)
      const frame = result.value as TerminalFrame | undefined
      if (typeof frame?.isCut === 'boolean' && frame.bytes instanceof Uint8Array)
        observe(source, frame)
      return result
    },
  })
  window.replayFrames = observation
}

export function observation(page: Page) {
  return page.evaluate(() => window.replayFrames)
}
