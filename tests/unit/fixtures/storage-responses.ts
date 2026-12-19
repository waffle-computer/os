import { expect } from 'bun:test'
import { externalClear } from '../../e2e/external-clear'

/** Neither the former client request nor the browser test helper may clear a shipped origin. */
export async function expectNoClear(origin: URL | string, refusal: number) {
  for (const path of ['/clear-site-data', externalClear.path]) {
    const url = new URL(path, origin)
    for (const site of ['same-origin', 'cross-site']) {
      const response = await fetch(url, {
        method: externalClear.method,
        headers: { 'Sec-Fetch-Site': site },
      })
      expect(response.status).toBe(refusal)
      expect(response.headers.has('Clear-Site-Data')).toBe(false)
    }
    const response = await fetch(url)
    expect(response.headers.has('Clear-Site-Data')).toBe(false)
  }
  const home = await fetch(origin)
  expect(home.status).toBe(200)
  expect(home.headers.has('Clear-Site-Data')).toBe(false)
}
