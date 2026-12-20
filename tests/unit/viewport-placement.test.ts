import { expect, test } from 'bun:test'
import { ViewportPlacement, PlacementKind, Uncertainty } from '../../src/ui/viewport-placement'

const point = (x: number, y: number, scale = 1) => ({
  clientX: x,
  clientY: y,
  screenX: Math.round(x * scale - 1820),
  screenY: Math.round(y * scale + 91),
})

test.each([1, 1.25, 1.5])(
  'bounds signed positions and rounded scale %s without assuming a pixel ratio',
  (scale) => {
    const fit = new ViewportPlacement()
    for (const n of [3, 901]) fit.observe(point(n, n, scale), 1000, 1000, n)
    expect(fit.value.kind).toBe(PlacementKind.Uncertain)
    fit.observe(point(471, 450, scale), 1000, 1000, 902)
    const current = fit.value
    if (current.kind !== PlacementKind.Measured) throw Error('missing fit')
    expect(Math.abs(current.x.scale - scale)).toBeLessThanOrEqual(current.x.scaleError)
    expect(Math.abs(current.y.scale - scale)).toBeLessThanOrEqual(current.y.scaleError)
    expect(
      Math.abs(current.x.screenAtAnchor - (scale * current.x.anchor - 1820)),
    ).toBeLessThanOrEqual(current.x.offsetError)
    fit.observe(point(567, 663, scale), 1000, 1000, 903)
    expect(fit.value).toBe(current)
    fit.observe({ ...point(568, 664, scale), screenX: 700 }, 1000, 1000, 904)
    expect(fit.value).toEqual({ kind: PlacementKind.Uncertain, reason: Uncertainty.Inconsistent })
  },
)

test('requires enough recent motion on both axes in one unchanged geometry', () => {
  const fit = new ViewportPlacement()
  for (const n of [1, 200, 599]) fit.observe(point(n, 1), 800, 600, n)
  expect(fit.value.kind).toBe(PlacementKind.Uncertain)
  fit.observe(point(5, 5), 800, 600, 20000)
  fit.observe(point(600, 400), 800, 600, 20001)
  expect(fit.value.kind).toBe(PlacementKind.Uncertain)
  fit.invalidate(Uncertainty.Changed)
  fit.observe(point(200, 211), 800, 600, 20002)
  expect(fit.value).toEqual({ kind: PlacementKind.Uncertain, reason: Uncertainty.Changed })
})

test('flat, missing, reversed and inconsistent samples never produce a placement', () => {
  for (const sample of [
    () => 0,
    () => Number.NaN,
    (n: number) => -n,
    (n: number) => (n === 200 ? 700 : n),
  ]) {
    const fit = new ViewportPlacement()
    for (const n of [1, 200, 500]) fit.observe({ ...point(n, n), screenY: sample(n) }, 800, 600, n)
    expect(fit.value).toEqual({ kind: PlacementKind.Uncertain, reason: Uncertainty.Inconsistent })
  }
})

function expectInconsistent(samples: readonly (readonly [number, number])[]) {
  const fit = new ViewportPlacement()
  for (const [c, s] of samples) {
    fit.observe({ clientX: c, clientY: c, screenX: s, screenY: s }, 1000, 1000, c)
  }
  expect(fit.value).toEqual({ kind: PlacementKind.Uncertain, reason: Uncertainty.Inconsistent })
}

test('all observations must allow one common slope on each axis', () => {
  expectInconsistent([
    [0, 0],
    [400, 405],
    [800, 800],
  ])
})

test('a noisy middle point cannot establish movement if both endpoints may coincide', () => {
  expectInconsistent([
    [0, 0],
    [600, 3],
    [800, 2],
  ])
})
