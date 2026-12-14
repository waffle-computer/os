import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'vite'
import { test, expect } from '@playwright/test'
import getPort from 'get-port'

test('the dev server serves verified compressed archive bytes without Content-Encoding', async ({
  request,
}) => {
  const host = '127.0.0.1'
  const port = await getPort({ host })
  const server = await createServer({ server: { host, port, strictPort: true, hmr: false } })
  try {
    await server.listen()
    const path = '/node_modules/@waffle-os/python/assets/python-stdlib.tgz'
    const response = await request.get('http://' + host + ':' + port + path)
    expect(response.status()).toBe(200)
    expect(response.headers()['content-encoding']).toBeUndefined()
    expect(response.headers()['content-type']).toBe('application/octet-stream')
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    expect(digest(await response.body())).toBe(digest(readFileSync('.' + path)))
  } finally {
    await server.close()
  }
})
