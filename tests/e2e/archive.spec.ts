import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { manifest } from '../../scripts/manifest.ts'
import { PYTHON_STDLIB_KEY } from '../../src/session/catalog.ts'

test('the release origin serves verified compressed Python stdlib bytes without Content-Encoding', async ({
  request,
}) => {
  const image = await manifest()
  const stdlib = image.payloads[PYTHON_STDLIB_KEY]!
  const response = await request.get(stdlib.url, {
    headers: { origin: 'https://os.waffleos.dev', 'accept-encoding': 'identity' },
  })
  expect(response.status()).toBe(200)
  expect(response.headers()['content-encoding']).toBeUndefined()
  expect(response.headers()['content-type']).toBe('application/gzip')
  expect(response.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  expect(response.headers()['cross-origin-resource-policy']).toBe('cross-origin')
  expect(response.headers()['access-control-allow-origin']).toBe('*')
  const bytes = await response.body()
  expect(bytes.byteLength).toBe(stdlib.compressedBytes)
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(stdlib.sha256)
})
