import { expect, test } from 'bun:test'
import { siteData, StorageRepair } from '../../src/session/site-data'
import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from '../../src/session/site-data-contract'
import { Site } from './site'

const MIB = 1024 * 1024
/** What a server without the route answers when it sends its page for every path. */
const FALLBACK_PAGE = () => new Response('<!doctype html>')

const live = () => new AbortController().signal
/** Until a released lock is free again. */
const released = () => new Promise((resolve) => setTimeout(resolve, 0))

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
    siteData(site.host).systemRuns()()
    await released()
    expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.HoldsFiles)
    expect(site.requests).toEqual([])
  })
}

test('the user can erase broken storage that may have files, by the same request', async () => {
  const site = new Site()
  site.estimate = { usage: 25 * MIB }
  siteData(site.host).systemRuns()()
  await released()
  const tab = siteData(site.host)
  // Nobody was asked yet, so nobody can have agreed.
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.HoldsFiles)
  expect(site.requests).toEqual([])
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Cleared)
  expect(site.requests).toEqual([{ path: CLEAR_SITE_DATA_PATH, method: CLEAR_SITE_DATA_METHOD }])
})

test('the user who agreed to erase old files does not erase those of a later system', async () => {
  const site = new Site()
  const [tab, other] = [siteData(site.host), siteData(site.host)]
  other.systemRuns()()
  await released()
  expect(await tab.repairStorage(live())).toBe(StorageRepair.HoldsFiles)
  // It may run in a page that a clear gave other locks, so only its note tells.
  other.systemRuns()()
  await released()
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Running)
  expect(site.requests).toEqual([])
})

for (const way of ['repairStorage', 'eraseStorage'] as const) {
  test(`${way} does not take a root from before a clear for broken storage`, async () => {
    const site = new Site()
    const tab = siteData(site.host)
    siteData(site.host).systemRuns()()
    await released()
    expect(await tab.repairStorage(live())).toBe(StorageRepair.HoldsFiles)

    const { getDirectory } = site.host.storage
    site.host.storage.getDirectory = async () => {
      site.host.storage.getDirectory = getDirectory
      const root = await getDirectory()
      // The browser's settings cleared the data, and another tab stored a file since.
      site.clear()
      site.directories.add('new')
      return root
    }
    expect(await tab[way](live())).toBe(StorageRepair.Running)
    expect(site.requests).toEqual([])
    expect(site.staleUses).toBe(0)
    expect(Array.from(site.directories)).toEqual(['new'])
  })
}

test('a check that a clear and a new system overtook after its create removes nothing', async () => {
  const site = new Site()
  site.failure = undefined
  const { getDirectory } = site.host.storage
  site.host.storage.getDirectory = async () => {
    const root = await getDirectory()
    const getDirectoryHandle = async (name: string, options?: FileSystemGetDirectoryOptions) => {
      const created = await root.getDirectoryHandle(name, options)
      // The page was suspended here.
      site.clear()
      siteData(site.host).systemRuns()
      site.directories.add('new')
      return created
    }
    return { ...root, getDirectoryHandle }
  }
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Running)
  expect(site.staleUses).toBe(0)
  expect(site.requests).toEqual([])
  expect(Array.from(site.directories)).toEqual(['new'])
})

test('a root from before a clear that left no trace is not taken for broken storage', async () => {
  const site = new Site()
  const { getDirectory } = site.host.storage
  site.host.storage.getDirectory = async () => {
    site.host.storage.getDirectory = getDirectory
    const root = await getDirectory()
    site.clear()
    return root
  }
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Working)
  expect(site.requests).toEqual([])
})

test('a server that does not answer is given up on, so it cannot clear the data later', async () => {
  const site = new Site()
  let request: AbortSignal | null | undefined
  site.host.fetch = (_path, { signal }) => {
    request = signal
    return new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason as Error))
    })
  }
  await expect(siteData(site.host, 0).repairStorage(live())).rejects.toThrow('timed out')
  expect(request?.aborted).toBe(true)
})

test('erasing still needs storage that is broken, a server that clears it, and a session', async () => {
  const site = new Site()
  const { eraseStorage } = siteData(site.host)
  await expect(eraseStorage(AbortSignal.abort(new Error('closed')))).rejects.toThrow('closed')
  expect(site.requests).toEqual([])

  site.answer = FALLBACK_PAGE
  await expect(eraseStorage(live())).rejects.toThrow('did not clear the data')
  expect(site.requests).toHaveLength(1)

  site.failure = undefined
  expect(await eraseStorage(live())).toBe(StorageRepair.Working)
  expect(site.requests).toHaveLength(1)
})

for (const way of ['repairStorage', 'eraseStorage'] as const) {
  test(`${way} clears nothing until every system of another tab is gone`, async () => {
    const site = new Site()
    const tab = siteData(site.host)
    const ends = [siteData(site.host).systemRuns(), siteData(site.host).systemRuns()]
    for (const end of ends) {
      expect(await tab[way](live())).toBe(StorageRepair.Running)
      end()
      await released()
    }
    // Only the lock kept it from clearing: nothing else says that a system ran.
    site.local?.clear()
    expect(site.requests).toEqual([])
    expect(await tab[way](live())).toBe(StorageRepair.Cleared)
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

test('nothing is repaired once another tab starts a system during the check', async () => {
  const site = new Site()
  const [tab, other] = [siteData(site.host), siteData(site.host)]
  const { estimate } = site.host.storage
  site.host.storage.estimate = async () => {
    other.systemRuns()
    return estimate()
  }
  expect(await tab.repairStorage(live())).toBe(StorageRepair.Running)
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
