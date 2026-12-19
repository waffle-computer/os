import { test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, preview } from 'vite'
import config from '../../vite.config'
import { expectNoClear } from './fixtures/storage-responses'

const HOST = '127.0.0.1'
const options = { host: HOST, port: 0 }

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
      await expectNoClear(dev.resolvedUrls!.local[0]!, 404)
    } finally {
      await dev.close()
    }
    const built = await preview({ ...settings, preview: options })
    try {
      await expectNoClear(built.resolvedUrls!.local[0]!, 404)
    } finally {
      await built.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
