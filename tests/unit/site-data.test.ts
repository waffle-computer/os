import { expect, test } from 'bun:test'
import { ERASE_TICKET, siteData, StorageRepair } from '../../src/session/site-data'
import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from '../../src/session/site-data-contract'
import { Site } from './site'

const live = () => new AbortController().signal
const fallback = () => new Response('<!doctype html>')

async function asked(site: Site, timeout?: number) {
  const tab = siteData(site.host, timeout)
  expect(await tab.repairStorage(live())).toBe(StorageRepair.HoldsFiles)
  expect(site.requests).toEqual([])
  return tab
}

test('even with no marker a fresh start only asks, and only explicit erase sends a POST', async () => {
  const site = new Site()
  const tab = await asked(site)
  expect(site.probes).toHaveLength(2)
  expect(await tab.repairStorage(live())).toBe(StorageRepair.HoldsFiles)
  expect(site.requests).toEqual([])
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Cleared)
  expect(site.requests).toEqual([{ path: CLEAR_SITE_DATA_PATH, method: CLEAR_SITE_DATA_METHOD }])
})

test('a user who has not seen the warning cannot erase', async () => {
  const site = new Site()
  const tab = siteData(site.host)
  await tab.eraseStorage(live())
  await tab.eraseStorage(live())
  expect(site.requests).toEqual([])
  expect(site.probes).toEqual([])
})

test('a successful probe leaves no directory and never clears storage', async () => {
  const site = new Site()
  site.failure = undefined
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Working)
  expect(site.requests).toEqual([])
  expect(site.directories.size).toBe(0)
})

test('an intervening boot invalidates an earlier question even when the lock is refused', async () => {
  const site = new Site()
  const tab = await asked(site)
  site.lockFailure = new Error('refused')
  await expect(tab.acquire(live())).rejects.toThrow('refused')
  site.lockFailure = undefined
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Running)
  expect(site.requests).toEqual([])
})

test('a new question supersedes an answer queued behind the lock', async () => {
  const site = new Site()
  const tab = await asked(site)
  const first = tab.eraseStorage(live())
  const second = tab.repairStorage(live())
  expect(await first).toBe(StorageRepair.Running)
  expect(await second).toBe(StorageRepair.HoldsFiles)
  expect(site.requests).toEqual([])
})

test('a later system in the same bucket invalidates the answer', async () => {
  const site = new Site()
  const other = siteData(site.host)
  const tab = await asked(site)
  const end = await other.acquire(live())
  end()
  await site.released()
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Running)
  expect(site.requests).toEqual([])
})

for (const preexisting of [false, true]) {
  test(`a failed marker write after a new boot cannot revive consent (prior marker ${preexisting})`, async () => {
    const site = new Site()
    const other = siteData(site.host)
    if (preexisting) site.local!.set(ERASE_TICKET, 'prior')
    const tab = await asked(site)
    const { failure } = site
    site.failure = undefined
    site.markerWriteFailure = new DOMException('full', 'QuotaExceededError')
    const end = await other.acquire(live())
    site.directories.add('new')
    end()
    await site.released()
    site.failure = failure
    await tab.eraseStorage(live())
    expectPreserved(site)
  })
}

test('a marker read failure cannot authorize deletion', async () => {
  const site = new Site()
  const tab = await asked(site)
  site.markerReadFailure = new Error('denied')
  site.directories.add('new')
  await expect(tab.eraseStorage(live())).rejects.toThrow('denied')
  expectPreserved(site)
})

test('unreadable storage or a failed initial write cannot issue an erase question', async () => {
  const site = new Site()
  const tab = siteData(site.host)
  site.markerReadFailure = new Error('denied')
  await expect(tab.repairStorage(live())).rejects.toThrow('denied')
  site.markerReadFailure = undefined
  site.markerWriteFailure = new Error('full')
  await expect(tab.repairStorage(live())).rejects.toThrow('full')
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Running)
  expect(site.requests).toEqual([])
})

test('a marker change while comparing roots prevents any file operation', async () => {
  const site = new Site()
  site.afterComparison = () => {
    site.afterComparison = () => site.local!.set(ERASE_TICKET, 'new')
  }
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Running)
  expect(site.probes).toEqual([])
  expect(site.requests).toEqual([])
})

function replaceBucket(site: Site) {
  site.clear()
  site.directories.add('new')
}

function expectPreserved(site: Site) {
  expect(site.staleUses).toBe(0)
  expect(site.requests).toEqual([])
  expect(Array.from(site.directories)).toEqual(['new'])
}

function replaceKeepingTicket(site: Site) {
  const ticket = site.local!.get(ERASE_TICKET)!
  replaceBucket(site)
  site.local!.set(ERASE_TICKET, ticket)
}

for (const action of ['repairStorage', 'eraseStorage'] as const) {
  test(`${action} never creates through a stale root with the same ticket`, async () => {
    const site = new Site()
    const tab = await asked(site)
    site.afterRoot = () => {
      site.afterRoot = undefined
      replaceKeepingTicket(site)
    }
    expect(await tab[action](live())).toBe(StorageRepair.Running)
    expectPreserved(site)
  })

  test(`${action} never cleans up through a stale root with the same ticket`, async () => {
    const site = new Site()
    const tab = await asked(site)
    site.failure = undefined
    site.afterCreate = () => replaceKeepingTicket(site)
    expect(await tab[action](live())).toBe(StorageRepair.Running)
    expectPreserved(site)
  })
}

test('clearing a bucket without a ticket during a check never uses the stale root', async () => {
  const site = new Site()
  site.afterRoot = () => {
    site.afterRoot = undefined
    replaceBucket(site)
  }
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Running)
  expectPreserved(site)
})

test('clearing a bucket without a ticket after creation prevents cleanup on the old root', async () => {
  const site = new Site()
  site.failure = undefined
  site.afterCreate = () => replaceBucket(site)
  expect(await siteData(site.host).repairStorage(live())).toBe(StorageRepair.Running)
  expectPreserved(site)
})

test('a changed bucket invalidates consent even if still broken and the ticket stays', async () => {
  const site = new Site()
  const tab = await asked(site)
  const { failure } = site
  replaceKeepingTicket(site)
  site.failure = failure
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Running)
  expectPreserved(site)
})

test('an unchanged bucket recovered before erase keeps its files', async () => {
  const site = new Site()
  const tab = await asked(site)
  site.failure = undefined
  site.directories.add('new')
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Working)
  expectPreserved(site)
})

test('identity failure is never evidence of broken storage, even for InvalidStateError', async () => {
  const site = new Site()
  const tab = await asked(site)
  site.identityFailure = site.failure
  await expect(tab.eraseStorage(live())).rejects.toThrow('state had changed')
  await expect(tab.repairStorage(live())).rejects.toThrow('state had changed')
  expect(site.probes).toHaveLength(2)
  expect(site.requests).toEqual([])
})

test('failed identity verification after create leaves the empty probe alone', async () => {
  const site = new Site()
  site.failure = undefined
  site.afterCreate = () => {
    site.identityFailure = new Error('identity unknown')
  }
  await expect(siteData(site.host).repairStorage(live())).rejects.toThrow('identity unknown')
  expect(Array.from(site.directories)).toEqual(site.probes)
  expect(site.requests).toEqual([])
})

test('a clear during the last failed create invalidates the question before POST', async () => {
  const site = new Site()
  const tab = await asked(site)
  const get = site.host.storage.getDirectory
  let creates = 0
  site.host.storage.getDirectory = async () => {
    const root = await get()
    const create = root.getDirectoryHandle
    root.getDirectoryHandle = async (name, options) => {
      const result = create(name, options)
      if (++creates === 2) replaceBucket(site)
      return result
    }
    return root
  }
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Running)
  expectPreserved(site)
})

test('a server that does not answer is given up on', async () => {
  const site = new Site()
  const tab = await asked(site, 0)
  let request: AbortSignal | null | undefined
  site.host.fetch = (_path, { signal }) => {
    request = signal
    return new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason as Error))
    })
  }
  await expect(tab.eraseStorage(live())).rejects.toThrow('timed out')
  expect(request?.aborted).toBe(true)
})

test('an aborted check or erase never posts', async () => {
  const site = new Site()
  const tab = await asked(site)
  const closed = AbortSignal.abort(new Error('closed'))
  await expect(tab.eraseStorage(closed)).rejects.toThrow('closed')
  await expect(tab.repairStorage(closed)).rejects.toThrow('closed')
  expect(site.requests).toEqual([])
})

for (const action of ['repairStorage', 'eraseStorage'] as const) {
  test(`${action} clears nothing until every runtime is gone`, async () => {
    const site = new Site()
    const tab = await asked(site)
    const other = siteData(site.host)
    const ends = [await other.acquire(live()), await other.acquire(live())]
    for (const end of ends) {
      expect(await tab[action](live())).toBe(StorageRepair.Running)
      end()
    }
    await site.released()
    expect(site.requests).toEqual([])
    expect(await tab.repairStorage(live())).toBe(StorageRepair.HoldsFiles)
  })
}

for (const name of ['QuotaExceededError', 'NotAllowedError', 'NotFoundError', 'UnknownError']) {
  test(`storage that fails with ${name} is never erased`, async () => {
    const site = new Site()
    const tab = await asked(site)
    site.failure = new DOMException('refused', name)
    expect(await tab.eraseStorage(live())).toBe(StorageRepair.Working)
    expect(site.requests).toEqual([])
  })
}

test('of two simultaneous answers only one clears storage', async () => {
  const site = new Site()
  const first = await asked(site)
  const second = await asked(site)
  const repairs = await Promise.all([first.eraseStorage(live()), second.eraseStorage(live())])
  expect(repairs).toEqual([StorageRepair.Cleared, StorageRepair.Running])
  expect(site.clears).toBe(1)
})

test('a server without the route fails with its status and a later request can succeed', async () => {
  const site = new Site()
  const tab = await asked(site)
  const { answer } = site
  site.answer = () => new Response(null, { status: 404 })
  await expect(tab.eraseStorage(live())).rejects.toThrow('status 404')
  site.answer = answer
  expect(await tab.eraseStorage(live())).toBe(StorageRepair.Cleared)
})

test('an answer that cleared nothing fails, though the page cannot see the missing header', async () => {
  const site = new Site()
  const tab = await asked(site)
  site.answer = fallback
  await expect(tab.eraseStorage(live())).rejects.toThrow('did not clear the data')
  expect(site.requests).toHaveLength(1)
})

test('a page that is still there after the reload says so', async () => {
  const site = new Site()
  await expect(siteData(site.host, 0).reload()).rejects.toThrow('did not reload')
  expect(site.reloads).toBe(1)
})
