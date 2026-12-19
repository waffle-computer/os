import { beforeEach, describe, expect, test } from 'bun:test'
import { CommitQueue, commitKey } from '../../../src/compositor/commit-queue'
import type { WaylandConnection } from '../../../src/compositor/connection'
import type { SurfaceCommitEvent } from '../../../src/compositor/ports'

const FIRST_CLIENT = 1
const SECOND_CLIENT = 2
const WINDOW = 10
const CHILD = 11
const MENU = 12

/** The queue reads nothing else of a client, and joins commits that say nothing else. */
const client = (connectionGen: number) => ({ connectionGen }) as WaylandConnection

/** An update the queue handed over: the sequence number of each surface's commit. */
type Update = Readonly<Record<number, number>>

let read: Update[]
let onPage: Update[]
let dropped: number[]
let queue: CommitQueue
/** Keeps the worker busy with the pixels of each update, until `finishRead`. */
let isReading: boolean
let finishReads: (() => void)[]

beforeEach(() => {
  read = []
  onPage = []
  dropped = []
  isReading = false
  finishReads = []
  queue = new CommitQueue({
    read: (_, id, commits) => {
      const bySurface = commits.map(({ surfaceId, commitSeq }) => [surfaceId, commitSeq])
      const update: Update = Object.fromEntries(bySurface)
      read.push(update)
      const finish = () => queue.isRead(id, () => onPage.push(update))
      if (isReading) finishReads.push(finish)
      else queueMicrotask(finish)
    },
    drop: (_, { surfaceId }) => dropped.push(surfaceId),
  })
})

function commitOf(
  surfaceId: number,
  commitSeq: number,
  children: readonly number[] = [],
  connectionGen = FIRST_CLIENT,
): SurfaceCommitEvent {
  const subsurfacesAbove = children.map((child) => ({
    surfaceId: child,
    incarnation: 1,
    link: 1,
    x: 0,
    y: 0,
  }))
  return {
    connectionGen,
    surfaceId,
    surfaceIncarnation: 1,
    commitSeq,
    buffer: null,
    webGpuBuffer: null,
    viewport: null,
    windowGeometry: null,
    toRead: null,
    surfaceDamage: [],
    bufferDamage: [],
    subsurfacesBelow: [],
    subsurfacesAbove,
  } as unknown as SurfaceCommitEvent
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function push(...commits: readonly SurfaceCommitEvent[]): Promise<void> {
  queue.push(client(commits[0]!.connectionGen), commits)
  await settle()
}

/** The page is done with its nth update, counted from 1 like the updates' ids. */
async function finish(id: number): Promise<void> {
  queue.done(id)
  await settle()
}

async function finishRead(): Promise<void> {
  finishReads.shift()!()
  await settle()
}

describe('a commit', () => {
  test('waits until the page is done with the one before', async () => {
    await push(commitOf(WINDOW, 1))
    await push(commitOf(WINDOW, 2))
    expect(onPage).toEqual([{ [WINDOW]: 1 }])
    await finish(1)
    expect(onPage).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 2 }])
  })

  test('is read while the page has the one before, and all later ones go as one', async () => {
    for (let seq = 1; seq <= 200; seq++) await push(commitOf(WINDOW, seq))
    expect(read).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 2 }])
    await finish(1)
    expect(read).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 2 }, { [WINDOW]: 200 }])
    await finish(2)
    await finish(3)
    expect(onPage).toEqual(read)
    expect(read).toHaveLength(3)
  })

  test('is read only after the one before, so that later ones can still join it', async () => {
    isReading = true
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq))
    expect(read).toEqual([{ [WINDOW]: 1 }])
    await finishRead()
    expect(read).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 3 }])
  })

  test('does not wait for other surfaces or other clients', async () => {
    await push(commitOf(WINDOW, 1))
    await push(commitOf(MENU, 2))
    await push(commitOf(WINDOW, 3, [], SECOND_CLIENT))
    expect(onPage).toHaveLength(3)
  })

  test('makes room for the next when it never gets to the page', async () => {
    isReading = true
    await push(commitOf(WINDOW, 1))
    await push(commitOf(WINDOW, 2))
    await finish(1)
    expect(read).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 2 }])
  })

  test('is not sent early when the page says twice that it is done', async () => {
    for (const seq of [1, 2, 3, 4]) await push(commitOf(WINDOW, seq))
    await finish(1)
    await finish(1)
    expect(onPage).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 2 }])
  })
})

describe('commits that go together', () => {
  test('wait for all of their surfaces', async () => {
    await push(commitOf(WINDOW, 1))
    await push(commitOf(CHILD, 1))
    await push(commitOf(WINDOW, 2, [CHILD]), commitOf(CHILD, 2))
    await finish(1)
    expect(onPage).toHaveLength(2)
    await finish(2)
    expect(onPage[2]).toEqual({ [WINDOW]: 2, [CHILD]: 2 })
  })

  test('take along what waits for any of them', async () => {
    isReading = true
    await push(commitOf(WINDOW, 1), commitOf(CHILD, 1), commitOf(MENU, 1))
    await push(commitOf(WINDOW, 2))
    await push(commitOf(MENU, 2))
    await push(commitOf(CHILD, 2))
    await push(commitOf(WINDOW, 3), commitOf(CHILD, 3))
    await finishRead()
    expect(read.slice(1)).toEqual([{ [MENU]: 2 }, { [WINDOW]: 3, [CHILD]: 3 }])
  })

  test('stay together when one of them commits again on its own', async () => {
    isReading = true
    await push(commitOf(WINDOW, 1))
    await push(commitOf(WINDOW, 2), commitOf(CHILD, 2))
    await push(commitOf(CHILD, 3))
    expect(read).toHaveLength(1)
    await finishRead()
    expect(read[1]).toEqual({ [WINDOW]: 2, [CHILD]: 3 })
  })
})

describe('a surface that is gone', () => {
  let retired: number[]

  beforeEach(() => {
    retired = []
  })

  const retire = async (surfaceId: number) => {
    queue.retire(commitKey(commitOf(surfaceId, 0)), () => retired.push(surfaceId))
    await settle()
  }

  test('loses the commit that waits, and keeps what is read already', async () => {
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq))
    await retire(WINDOW)
    expect(dropped).toEqual([WINDOW])
    await finish(1)
    expect(retired).toEqual([])
    await finish(2)
    expect(retired).toEqual([WINDOW])
    expect(onPage).toEqual([{ [WINDOW]: 1 }, { [WINDOW]: 2 }])
  })

  test('leaves the surfaces that waited with it', async () => {
    isReading = true
    await push(commitOf(WINDOW, 1))
    await push(commitOf(WINDOW, 2), commitOf(CHILD, 2))
    await retire(WINDOW)
    expect(dropped).toEqual([WINDOW])
    expect(read).toEqual([{ [WINDOW]: 1 }, { [CHILD]: 2 }])
  })

  test('is retired at once when nothing names it', async () => {
    await push(commitOf(WINDOW, 1))
    await retire(CHILD)
    expect(retired).toEqual([CHILD])
  })

  test('is retired after the last commit of its parent that names it', async () => {
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq, [CHILD]))
    await retire(CHILD)
    await finish(1)
    await finish(2)
    expect(retired).toEqual([])
    await finish(3)
    expect(retired).toEqual([CHILD])
  })
})

test('a client that is gone leaves nothing, and other clients as they were', async () => {
  for (const connection of [FIRST_CLIENT, SECOND_CLIENT]) {
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq, [], connection))
  }
  let isRetired = false
  queue.retire(commitKey(commitOf(WINDOW, 0)), () => (isRetired = true))
  queue.disconnect(FIRST_CLIENT)
  expect(isRetired).toBe(true)
  // What was read is handed over too, and the worker sees that its client is gone.
  const handedOver = [{ [WINDOW]: 1 }, { [WINDOW]: 1 }, { [WINDOW]: 2 }]
  expect(onPage).toEqual(handedOver)
  const others = read.length
  await finish(1)
  expect(onPage).toEqual(handedOver)
  expect(read).toHaveLength(others)
  await finish(3)
  expect(onPage.slice(handedOver.length)).toEqual([{ [WINDOW]: 2 }])
  expect(read.at(-1)).toEqual({ [WINDOW]: 3 })
})

describe('what a client asks after its commits', () => {
  const asked: string[] = []
  const ask = (surfaceId: number, name: string) =>
    queue.after(commitKey(commitOf(surfaceId, 0)), () => asked.push(name))

  beforeEach(() => asked.splice(0))

  test('goes to the page at once when those are done', async () => {
    ask(WINDOW, 'early')
    await push(commitOf(WINDOW, 1))
    queue.done(1)
    ask(WINDOW, 'late')
    expect(asked).toEqual(['early', 'late'])
  })

  test('waits for the last of them, and for no later one', async () => {
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq))
    ask(WINDOW, 'menu')
    ask(MENU, 'other')
    // This one joins the third, and takes along what waits for that.
    await push(commitOf(WINDOW, 4), commitOf(CHILD, 4))
    ask(WINDOW, 'submenu')
    expect(asked).toEqual(['other'])
    for (const id of [1, 2]) {
      queue.done(id)
      await settle()
      expect(asked).toEqual(['other'])
    }
    await push(commitOf(WINDOW, 5))
    queue.done(3)
    expect(asked).toEqual(['other', 'menu', 'submenu'])
  })

  test('goes there also when they never do', async () => {
    isReading = true
    await push(commitOf(WINDOW, 1))
    ask(WINDOW, 'menu')
    queue.done(1)
    expect(asked).toEqual(['menu'])
  })

  test('goes there at once while the page is hidden', async () => {
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq))
    ask(WINDOW, 'menu')
    queue.setPageHidden(true)
    ask(WINDOW, 'submenu')
    expect(asked).toEqual(['menu', 'submenu'])
    queue.setPageHidden(false)
    ask(WINDOW, 'late')
    for (const id of [1, 2]) await finish(id)
    expect(asked).toEqual(['menu', 'submenu'])
    await finish(3)
    expect(asked).toEqual(['menu', 'submenu', 'late'])
  })

  test('goes there when the surface is gone', async () => {
    for (const seq of [1, 2, 3]) await push(commitOf(WINDOW, seq))
    ask(WINDOW, 'menu')
    queue.retire(commitKey(commitOf(WINDOW, 3)), () => asked.push('retired'))
    expect(asked).toEqual(['menu'])
    for (const id of [1, 2]) await finish(id)
    expect(asked).toEqual(['menu', 'retired'])
  })

  test('is dropped with the client', async () => {
    await push(commitOf(WINDOW, 1))
    ask(WINDOW, 'menu')
    queue.disconnect(FIRST_CLIENT)
    queue.done(1)
    expect(asked).toEqual([])
  })
})
