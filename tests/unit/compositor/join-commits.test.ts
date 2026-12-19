import { describe, expect, test } from 'bun:test'
import { EVERYTHING } from '../../../src/compositor/damage'
import { joinCommits } from '../../../src/compositor/join-commits'
import type { Rect, SurfaceCommitEvent } from '../../../src/compositor/ports'
import { HoldStage, type BufferHold } from '../../../src/compositor/surface'
import { WlOutputTransform, WlShmFormat } from '../../../src/compositor/protocol/enums'
import { NO_CONFIGURE, type ConfigureSerial } from '../../../src/wm'

const MAX_RECTS = 16
const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
})
const serial = (value: number) => value as ConfigureSerial

function shmBuffer(width: number, height: number): Partial<SurfaceCommitEvent> {
  const size = { width, height, stride: width * 4, format: WlShmFormat.Xrgb8888 }
  const toRead = { buffer: {}, stage: HoldStage.Reading } as BufferHold
  return { buffer: { bufferId: 21, fdHandle: 3, offset: 0, ...size }, bufferChanged: true, toRead }
}

function commitEvent(patch: Partial<SurfaceCommitEvent> = {}): SurfaceCommitEvent {
  return {
    connectionGen: 1,
    surfaceId: 10,
    surfaceIncarnation: 1,
    commitSeq: 1,
    buffer: null,
    webGpuBuffer: null,
    bufferChanged: false,
    toRead: null,
    frameMissing: false,
    surfaceDamage: [],
    bufferDamage: [],
    bufferScale: 1,
    bufferTransform: WlOutputTransform.Normal,
    inputRegion: null,
    viewport: null,
    windowGeometry: null,
    answers: NO_CONFIGURE,
    popupGeometry: null,
    subsurfacesBelow: [],
    subsurfacesAbove: [],
    hasFrameCallbacks: false,
    ...patch,
  }
}

/** A frame of the usual size. */
const frame = (patch: Partial<SurfaceCommitEvent> = {}) =>
  commitEvent({ ...shmBuffer(64, 48), ...patch })
/** The commit after a frame, which brings none of its own. */
const without = ({ buffer, webGpuBuffer }: SurfaceCommitEvent, patch = {}) =>
  commitEvent({ buffer, webGpuBuffer, ...patch })
const WHOLE_BUFFER = { surfaceDamage: [], bufferDamage: [EVERYTHING] }

describe('the damage of two joined commits', () => {
  test('is what either of them changed', () => {
    const older = frame({ bufferDamage: [rect(0, 0, 4, 4)], surfaceDamage: [rect(1, 1, 2, 2)] })
    const newer = frame({ bufferDamage: [rect(9, 9, 4, 4)], surfaceDamage: [rect(5, 5, 2, 2)] })
    expect(joinCommits(older, newer)).toMatchObject({
      bufferDamage: [rect(0, 0, 4, 4), rect(9, 9, 4, 4)],
      surfaceDamage: [rect(1, 1, 2, 2), rect(5, 5, 2, 2)],
    })
  })

  test('stays short however many commits join', () => {
    let joined = frame({ bufferDamage: [rect(0, 0, 1, 1)] })
    for (let x = 1; x < 48; x++) {
      joined = joinCommits(joined, frame({ bufferDamage: [rect(x, x, 1, 1)] }))
      expect(joined.bufferDamage.length).toBeLessThanOrEqual(MAX_RECTS)
    }
    const right = Math.max(...joined.bufferDamage.map(({ x, width }) => x + width))
    const left = Math.min(...joined.bufferDamage.map(({ x }) => x))
    expect([left, right]).toEqual([0, 48])
  })

  const changes: Record<string, Partial<SurfaceCommitEvent>> = {
    size: shmBuffer(32, 24),
    scale: { bufferScale: 2 },
    transform: { bufferTransform: WlOutputTransform.V180 },
    viewport: {
      viewport: { srcX: 1, srcY: 1, srcWidth: 8, srcHeight: 8, dstWidth: 8, dstHeight: 8 },
    },
  }
  for (const [what, change] of Object.entries(changes)) {
    test(`is the whole buffer when the older one had another ${what}`, () => {
      const older = frame({ ...change, bufferDamage: [rect(0, 0, 4, 4)] })
      const newer = frame({ bufferDamage: [rect(9, 9, 4, 4)] })
      expect(joinCommits(older, newer)).toMatchObject(WHOLE_BUFFER)
    })
  }

  test('is still the whole buffer after a change there and back', () => {
    const there = frame({ ...shmBuffer(32, 24), bufferDamage: [rect(0, 0, 1, 1)] })
    const back = frame({ bufferDamage: [rect(0, 0, 1, 1)] })
    const joined = joinCommits(joinCommits(frame(), there), back)
    expect(joined).toMatchObject(WHOLE_BUFFER)
    expect(joinCommits(joined, without(back)).bufferDamage).toEqual(WHOLE_BUFFER.bufferDamage)
  })

  test('is the whole buffer when the surface was hidden in between', () => {
    const newer = frame({ bufferDamage: [rect(9, 9, 4, 4)] })
    expect(joinCommits(commitEvent({ bufferChanged: true }), newer)).toMatchObject(WHOLE_BUFFER)
  })

  test('is the whole buffer when the page lost the older frame', () => {
    const newer = frame({ bufferDamage: [rect(9, 9, 4, 4)] })
    expect(joinCommits(frame({ frameMissing: true }), newer)).toMatchObject(WHOLE_BUFFER)
  })
})

describe('the frame of two joined commits', () => {
  test('is the newer one', () => {
    const older = frame()
    const newer = frame()
    expect(joinCommits(older, newer).toRead).toBe(newer.toRead)
  })

  test('is the older one when the newer commit brings none', () => {
    const older = frame({ bufferDamage: [rect(0, 0, 4, 4)] })
    const joined = joinCommits(older, without(older))
    expect(joined).toMatchObject({ bufferChanged: true, bufferDamage: [rect(0, 0, 4, 4)] })
    expect(joined.toRead).toBe(older.toRead)
  })

  test('is none when the newer commit hides the surface', () => {
    const older = frame()
    older.toRead!.stage = HoldStage.Replaced
    const joined = joinCommits(older, commitEvent({ bufferChanged: true }))
    expect(joined).toMatchObject({ buffer: null, bufferChanged: true, toRead: null })
  })

  test('stays missing until a commit brings another', () => {
    const lost = frame({ frameMissing: true })
    expect(joinCommits(lost, without(lost)).frameMissing).toBe(true)
    expect(joinCommits(lost, frame()).frameMissing).toBe(false)
  })
})

describe('the configure that two joined commits answer', () => {
  const answersBoth = (older: SurfaceCommitEvent, newer: SurfaceCommitEvent) =>
    joinCommits({ ...older, answers: serial(3) }, { ...newer, answers: serial(7) }).answers

  test("is the newer commit's when that brings a frame", () => {
    expect(answersBoth(frame(), frame())).toBe(serial(7))
  })

  test("is the older commit's when the newer shows nothing new", () => {
    expect(answersBoth(frame(), without(frame()))).toBe(serial(3))
  })

  test("is the newer commit's when that changes the window's size", () => {
    const geometry = { windowGeometry: rect(0, 0, 8, 8) }
    expect(answersBoth(frame(), without(frame(), geometry))).toBe(serial(7))
    expect(answersBoth(frame(), without(frame(), { bufferScale: 2 }))).toBe(serial(7))
  })
})

test('two joined commits leave the surface as the newer one says', () => {
  const below = { surfaceId: 11, incarnation: 2, link: 3, x: 4, y: 5 }
  const older = frame({
    subsurfacesAbove: [below],
    inputRegion: [rect(0, 0, 1, 1)],
    popupGeometry: rect(1, 1, 64, 48),
    hasFrameCallbacks: true,
  })
  const state = {
    commitSeq: 2,
    subsurfacesBelow: [below],
    subsurfacesAbove: [],
    inputRegion: null,
    popupGeometry: rect(30, 20, 64, 48),
    hasFrameCallbacks: false,
  }
  expect(joinCommits(older, frame(state))).toMatchObject(state)
})
