import { expect, test } from 'bun:test'
import { siteData, StorageRepair } from '../../src/session/site-data'
import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from '../../src/session/site-data-contract'
import { Site } from './site'

const MIB = 1024 * 1024
/** What a server without the route answers when it sends its page for every path. */
const FALLBACK_PAGE = () => new Response('<!doctype html>')

const live = () => new AbortController().signal

test('broken storage without files is cleared by one POST to the site itself', async () => {
  const site = new Site()
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Cleared)
  expect(site.requests).toEqual([{ path: CLEAR_SITE_DATA_PATH, method: CLEAR_SITE_DATA_METHOD }])
})

test('storage that works is never cleared, and the check leaves nothing behind', async () => {
  const site = new Site()
  site.failure = undefined
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Working)
  expect(site.requests).toEqual([])
  expect(site.directories.size).toBe(0)
})

for (const [holds, estimate] of [
  ['files', { usage: 25 * MIB, usageDetails: { fileSystem: 17 * MIB, caches: 8 * MIB } }],
  ['something the browser does not break down', { usage: 17 * MIB }],
  ['an unknown amount', {}],
] as const) {
  test(`broken storage that holds ${holds} is never cleared`, async () => {
    const site = new Site()
    site.estimate = estimate
    expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.HoldsFiles)
    expect(site.requests).toEqual([])
  })
}

for (const [title, local] of [
  ['a system ran, even if the browser reports no files', new Map<string, string>()],
  ['a system ran in a browser that refuses localStorage', undefined],
] as const) {
  test(`broken storage is never cleared after ${title}`, async () => {
    const site = new Site()
    site.local = local
    siteData(site.host).rememberFiles()
    expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.HoldsFiles)
    expect(site.requests).toEqual([])
  })
}

for (const [what, estimate] of [
  ['other kinds of storage hold', { usage: 90 * MIB, usageDetails: { caches: 90 * MIB } }],
  ['a cleared page was writing', { usage: 4 * MIB, usageDetails: { fileSystem: 4 * MIB } }],
] as const) {
  test(`what ${what} does not count as files`, async () => {
    const site = new Site()
    site.estimate = estimate
    expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Cleared)
  })
}

test('nothing is cleared once another tab runs a system, even one that starts during the check', async () => {
  const site = new Site()
  const [tab, other] = [siteData(site.host), siteData(site.host)]
  const { estimate } = site.host.storage
  site.host.storage.estimate = async () => {
    other.rememberFiles()
    return estimate()
  }
  expect(await tab.repairStorage(live())).toBe(StorageRepair.HoldsFiles)
  expect(site.requests).toEqual([])
})

for (const name of ['QuotaExceededError', 'NotAllowedError', 'NotFoundError', 'UnknownError']) {
  test(`storage that fails with ${name} is not the broken kind and is never cleared`, async () => {
    const site = new Site()
    site.failure = new DOMException('refused', name)
    expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Working)
    expect(site.requests).toEqual([])
  })
}

test('of two tabs that repair at once, one clears and the other finds working storage', async () => {
  const site = new Site()
  const [first, second] = [siteData(site.host), siteData(site.host)]
  const repairs = await Promise.all([first.repairStorage(live()), second.repairStorage(live())])
  expect(repairs).toEqual([StorageRepair.Cleared, StorageRepair.Working])
  expect(site.clears).toBe(1)
})

test('a server without the route fails with its status, and the next tab can try', async () => {
  const site = new Site()
  const { answer } = site
  site.answer = () => new Response(null, { status: 404 })
  await expect(siteData(site.host).repairStorage(live())).rejects.toThrow('status 404')
  site.answer = answer
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Cleared)
})

test('an answer that cleared nothing fails, though the page cannot see the missing header', async () => {
  const site = new Site()
  site.answer = FALLBACK_PAGE
  await expect(siteData(site.host).repairStorage(live())).rejects.toThrow('did not clear the data')
  expect(site.requests).toHaveLength(1)
})

test('a session closed before the check clears nothing', async () => {
  const site = new Site()
  const closed = AbortSignal.abort(new Error('closed'))
  await expect(siteData(site.host).repairStorage(closed)).rejects.toThrow('closed')
  expect(site.requests).toEqual([])
})

test('a page that is still there after the reload says so', async () => {
  const site = new Site()
  await expect(siteData(site.host, 0).reload()).rejects.toThrow('did not reload')
  expect(site.reloads).toBe(1)
})
