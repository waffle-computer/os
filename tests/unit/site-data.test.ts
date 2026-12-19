import { expect, test } from 'bun:test'
import { siteData } from '../../src/session/site-data'
import { Site } from './site'

test('running tabs share the lock and only disposal releases a grant', async () => {
  const site = new Site()
  const first = new AbortController()
  const releaseFirst = await siteData(site.host).acquire(first.signal)
  const releaseSecond = await siteData(site.host).acquire(new AbortController().signal)
  first.abort()
  releaseSecond()
  expect(await site.available()).toBe(false)
  releaseFirst()
  await site.released()
  expect(await site.available()).toBe(true)
})

test('an already cancelled request cannot acquire the running lock', async () => {
  const site = new Site()
  const closed = AbortSignal.abort(new Error('closed'))
  await expect(siteData(site.host).acquire(closed)).rejects.toThrow('closed')
  expect(await site.available()).toBe(true)
})

test('a refused navigation reports its original error', async () => {
  const site = new Site()
  site.host.reload = () => {
    throw new Error('Navigation refused')
  }
  await expect(siteData(site.host).reload()).rejects.toThrow('Navigation refused')
})

test('a page that is still there after the reload says so', async () => {
  const site = new Site()
  await expect(siteData(site.host, 0).reload()).rejects.toThrow('did not reload')
  expect(site.reloads).toBe(1)
})
