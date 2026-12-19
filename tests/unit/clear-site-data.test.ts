import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, preview } from 'vite'
import config from '../../vite.config'

const HOST = '127.0.0.1'
const options = { host: HOST, port: 0 }
const OLD_PATH = '/clear-site-data'

async function checkOldClient(origin: string) {
  for (const site of ['same-origin', 'cross-site']) {
    const response = await fetch(new URL(OLD_PATH, origin), {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': site },
    })
    expect(response.status).toBe(404)
    expect(response.headers.has('Clear-Site-Data')).toBe(false)
  }
  const home = await fetch(origin)
  expect(home.status).toBe(200)
  expect(home.headers.has('Clear-Site-Data')).toBe(false)
  const old = await fetch(new URL(OLD_PATH, origin))
  expect(old.headers.has('Clear-Site-Data')).toBe(false)
}

test('neither Vite server can clear storage for an older page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'waffle-vite-'))
  const dist = join(root, 'dist')
  const settings = { ...config, configFile: false as const, root }
  try {
    await mkdir(dist)
    for (const dir of [root, dist]) await writeFile(join(dir, 'index.html'), '<!doctype html>')
    const dev = await createServer({ ...settings, server: { ...options, hmr: false } })
    try {
      await dev.listen()
      await checkOldClient(dev.resolvedUrls!.local[0]!)
    } finally {
      await dev.close()
    }
    const built = await preview({ ...settings, preview: options })
    try {
      await checkOldClient(built.resolvedUrls!.local[0]!)
    } finally {
      await built.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
