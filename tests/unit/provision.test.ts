import { afterEach, expect, spyOn, test } from 'bun:test'
import { BootOutcomeKind, type PendingFile } from '@waffle-os/runtime'
import { imagePath, PYTHON, PYTHON_STDLIB_KEY, type Unit } from '../../src/session/catalog'
import { decode, encode, rooted } from '../../src/session/disk'
import type { Payload } from '../../src/session/download'
import { formatStatusLines } from '../../src/session/host-commands'
import { management } from '../../src/session/ownership'
import { nextFill } from '../../src/session/provision'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import {
  ALIAS,
  archiveUrl,
  GREP,
  MOVED,
  PROGRAM,
  programs,
  setPayloadUrl,
} from './fixtures/pending'

const payload = (name: string): Payload => ({ unit: { name } as Unit, bytes: new Uint8Array() })
const PROMPT = encode(`${LINE_EDITOR_READS}~ $ `)
const UNRELATED = ['cat', 'jq', 'sort'] as const
const activeSpies = new Set<ReturnType<typeof spyOn>>()

afterEach(() => {
  for (const spy of activeSpies) spy.mockRestore()
  activeSpies.clear()
})

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function trackFetches(
  app: ReturnType<typeof programs>,
  heldNames: ReadonlySet<string>,
  failedNames: ReadonlySet<string> = new Set(),
): {
  readonly started: string[]
  release(name?: string): void
  waitStarted(name: string): Promise<void>
} {
  const nameByUrl = new Map<string, string>()
  for (const unit of app.platform.image.units) {
    nameByUrl.set(app.platform.image.urls[unit.name]!, unit.name)
  }
  for (const [key, descriptor] of Object.entries(app.platform.image.payloads)) {
    nameByUrl.set(descriptor.url, key)
  }
  const gates = new Map(Array.from(heldNames, (name) => [name, Promise.withResolvers<void>()]))
  const arrivals = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const started: string[] = []
  const native = globalThis.fetch
  const intercepted = async (...args: Parameters<typeof native>) => {
    const url = requestUrl(args[0])
    const label = nameByUrl.get(url)
    if (label) {
      started.push(label)
      arrivals.get(label)?.resolve()
      if (failedNames.has(label)) return new Response('missing', { status: 404 })
      const gate = gates.get(label)
      if (gate) await gate.promise
    }
    return native(...args)
  }
  const spy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(intercepted, { preconnect: native.preconnect }),
  )
  activeSpies.add(spy)
  return {
    started,
    release(name?: string) {
      if (name !== undefined) {
        gates.get(name)?.resolve()
        return
      }
      for (const gate of gates.values()) gate.resolve()
    },
    async waitStarted(name: string) {
      if (started.includes(name)) return
      let arrival = arrivals.get(name)
      if (!arrival) {
        arrival = Promise.withResolvers<void>()
        arrivals.set(name, arrival)
      }
      await arrival.promise
    },
  }
}

async function pendingFiles(app: ReturnType<typeof programs>): Promise<Map<string, PendingFile>> {
  const base = imagePath((await app.session.status()).generation)
  return rooted(await app.disk, async (root) => {
    const files = new Map<string, PendingFile>()
    for (const unit of app.platform.image.units) {
      const info = await root.stat(base + unit.file.path)
      files.set(unit.name, { ...info, sha256: unit.file.sha256 })
    }
    return files
  })
}

async function flushTurns(): Promise<void> {
  await Promise.resolve()
  await Bun.sleep(0)
}

async function waitForInstalled(
  session: ReturnType<typeof programs>['session'],
  expected: number,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await session.status()).installed === expected) return
    await Bun.sleep(5)
  }
  expect((await session.status()).installed).toBe(expected)
}

test('publishing a payload waits for independent fills to drain', () => {
  const grep = payload('grep')
  const python: Payload = {
    ...payload(PYTHON),
    payloads: [{ key: PYTHON_STDLIB_KEY, sha256: '0'.repeat(64), files: [] }],
  }
  expect(nextFill([python, grep], false)).toBe(grep)
  expect(nextFill([python, grep], true)).toBe(grep)
  expect(nextFill([python], true)).toBe(python)
  expect(nextFill([python], false)).toBeUndefined()
  expect(nextFill([], true)).toBeUndefined()
})

async function openDeferredProvision(
  units: readonly string[],
  options: {
    readonly held?: readonly string[]
    readonly failed?: readonly string[]
    readonly onDemand?: readonly string[]
    readonly stdlib?: boolean
  } = {},
) {
  const app = programs(...units)
  for (const unit of app.platform.image.units) {
    if (options.onDemand?.includes(unit.name)) Object.assign(unit, { onDemand: true })
  }
  if (options.stdlib) setPayloadUrl(app.platform.image, PYTHON_STDLIB_KEY, archiveUrl)
  const fetches = trackFetches(app, new Set(options.held ?? []), new Set(options.failed ?? []))
  await app.session.open()
  expect(app.session.state.phase).toBe(Phase.Ready)
  expect(app.session.console.readiness).toBe(ShellReadiness.Starting)
  await flushTurns()
  expect(fetches.started).toEqual([])
  return {
    app,
    fetches,
    async close() {
      fetches.release()
      await app.session.close()
    },
  }
}

test('pre-prompt ordinary serve() downloads only the requested unit while unrelated downloads stay unscheduled', async () => {
  const ctx = await openDeferredProvision(['grep'].concat(UNRELATED), { held: UNRELATED })
  try {
    const files = await pendingFiles(ctx.app)
    await ctx.app.pendingCalls[0]!.handler(files.get('grep')!, new AbortController().signal)
    await flushTurns()

    expect(ctx.fetches.started).toEqual(['grep'])
    expect(await ctx.app.session.status()).toMatchObject({
      installed: 1,
      pending: UNRELATED.length,
    })
  } finally {
    await ctx.close()
  }
})

test('pre-prompt payload-bearing serve() downloads only the unit and its payload with zero unrelated downloads before or after publishPayloads()', async () => {
  const held = ['grep'].concat(UNRELATED)
  const ctx = await openDeferredProvision([PYTHON].concat(held), { held, stdlib: true })
  try {
    const files = await pendingFiles(ctx.app)
    await ctx.app.pendingCalls[0]!.handler(files.get(PYTHON)!, new AbortController().signal)
    await flushTurns()

    expect(ctx.fetches.started.toSorted()).toEqual([PYTHON, PYTHON_STDLIB_KEY].toSorted())
    const status = await ctx.app.session.status()
    expect(status).toMatchObject({ installed: 1, pending: held.length, failed: 0 })
    const osPy = await rooted(await ctx.app.disk, async (root) =>
      decode(
        (await root.readFile(`${imagePath(status.generation)}/usr/local/lib/python3.15/os.py`))
          .bytes,
      ),
    )
    expect(osPy).toContain('posix')
  } finally {
    await ctx.close()
  }
})

test('console ShellReadiness.Ready activates automatic background provisioning without blocking session.open()', async () => {
  const ctx = await openDeferredProvision(['grep', 'cat', 'jq'])
  try {
    ctx.app.boots[0]!.consoleHandle.pushOutput(PROMPT)
    expect(await ctx.app.session.console.ready).toBe(ShellReadiness.Ready)
    await waitForInstalled(ctx.app.session, ctx.app.platform.image.units.length)
    expect(ctx.fetches.started.toSorted()).toEqual(['cat', 'grep', 'jq'])
  } finally {
    await ctx.close()
  }
})

test('closing, halting, or resetting before readiness never starts automatic background provisioning', async () => {
  const closeCtx = await openDeferredProvision(['grep', 'cat'])
  try {
    const ready = closeCtx.app.session.console.ready
    await closeCtx.app.session.close()
    expect(await ready).toBe(ShellReadiness.Ended)
    await flushTurns()
    expect(closeCtx.fetches.started).toEqual([])
  } finally {
    await closeCtx.close()
  }

  const exitCtx = await openDeferredProvision(['grep', 'cat'])
  try {
    const closed = Promise.withResolvers<void>()
    exitCtx.app.session.onChange = (state) => {
      if (state.phase === Phase.Closed && !state.closing) closed.resolve()
    }
    exitCtx.app.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
    await closed.promise
    await flushTurns()
    expect(exitCtx.fetches.started).toEqual([])
  } finally {
    await exitCtx.close()
  }

  const resetCtx = await openDeferredProvision(['grep', 'cat'])
  try {
    await resetCtx.app.session.resetHome()
    expect(resetCtx.app.session.state.phase).toBe(Phase.Ready)
    resetCtx.app.boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
    expect(await resetCtx.app.session.console.ready).toBe(ShellReadiness.Ready)
    await flushTurns()
    expect(resetCtx.fetches.started).toEqual([])
  } finally {
    await resetCtx.close()
  }
})

test('pre-prompt lazy-path payload materialization downloads only the owning unit and payload and leaves unrelated units unscheduled', async () => {
  const held = ['grep'].concat(UNRELATED)
  const ctx = await openDeferredProvision([PYTHON].concat(held), { held, stdlib: true })
  try {
    await ctx.app.lazyCalls[0]!.materialize(
      '/usr/local/lib/python3.15/os.py',
      new AbortController().signal,
    )
    await flushTurns()

    expect(ctx.fetches.started.toSorted()).toEqual([PYTHON, PYTHON_STDLIB_KEY].toSorted())
    expect(await ctx.app.session.status()).toMatchObject({
      installed: 1,
      pending: held.length,
      failed: 0,
    })
  } finally {
    await ctx.close()
  }
})

test('reopening creates a fresh attempt whose background provisioning stays gated on its own console prompt', async () => {
  const ctx = await openDeferredProvision(['grep', 'cat'])
  try {
    await ctx.app.session.close()
    await flushTurns()
    expect(ctx.fetches.started).toEqual([])

    await ctx.app.session.open()
    await flushTurns()
    expect(ctx.fetches.started).toEqual([])

    ctx.app.boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
    expect(await ctx.app.session.console.ready).toBe(ShellReadiness.Ready)
    await waitForInstalled(ctx.app.session, 2)
    expect(ctx.fetches.started.toSorted()).toEqual(['cat', 'grep'])
  } finally {
    await ctx.close()
  }
})

async function startPythonDemandAcrossReadiness(
  ctx: Awaited<ReturnType<typeof openDeferredProvision>>,
): Promise<{ readonly read: Promise<void> }> {
  const read = ctx.app.lazyCalls[0]!.materialize(
    '/usr/local/lib/python3.15/os.py',
    new AbortController().signal,
  )
  await ctx.fetches.waitStarted(PYTHON_STDLIB_KEY)
  ctx.app.boots[0]!.consoleHandle.pushOutput(PROMPT)
  expect(await ctx.app.session.console.ready).toBe(ShellReadiness.Ready)
  await ctx.fetches.waitStarted('cat')
  return { read }
}

test('in-flight payload demand completes across readiness while priority fetch stays held', async () => {
  const ctx = await openDeferredProvision([PYTHON, 'cat', 'grep'], {
    held: [PYTHON_STDLIB_KEY, 'cat'],
    stdlib: true,
  })
  try {
    const { read } = await startPythonDemandAcrossReadiness(ctx)

    // Release python stdlib while `cat` remains held: the lazy read must complete immediately.
    ctx.fetches.release(PYTHON_STDLIB_KEY)
    await read
    const statusWhileHeld = await ctx.app.session.status()
    expect(statusWhileHeld.installed).toBeGreaterThanOrEqual(1)
    expect(ctx.app.session.listPrograms().find((item) => item.name === 'cat')?.state.kind).toBe(
      'pending',
    )

    ctx.fetches.release('cat')
    await waitForInstalled(ctx.app.session, 3)
  } finally {
    await ctx.close()
  }
})

test('failed priority fetch after readiness never deadlocks in-flight payload demand or remaining queue', async () => {
  const ctx = await openDeferredProvision([PYTHON, 'cat', 'grep'], {
    held: [PYTHON_STDLIB_KEY],
    failed: ['cat'],
    stdlib: true,
  })
  try {
    const { read } = await startPythonDemandAcrossReadiness(ctx)
    await flushTurns()

    ctx.fetches.release(PYTHON_STDLIB_KEY)
    await read
    await waitForInstalled(ctx.app.session, 2)
    expect(await ctx.app.session.status()).toMatchObject({ installed: 2, failed: 1, pending: 0 })
    expect(ctx.app.session.listPrograms().find((item) => item.name === 'cat')?.state.kind).toBe(
      'failed',
    )
    expect(ctx.app.session.listPrograms().find((item) => item.name === 'grep')?.state.kind).toBe(
      'installed',
    )
  } finally {
    await ctx.close()
  }
})

test('cancelled pre-prompt request whose fetch stays held never stalls an unrelated payload demand', async () => {
  const ctx = await openDeferredProvision([PYTHON, 'cat'], {
    held: ['cat'],
    stdlib: true,
  })
  try {
    const cancel = new AbortController()
    const catInstall = ctx.app.session.installProgram('cat', cancel.signal)
    await ctx.fetches.waitStarted('cat')
    cancel.abort()
    await expect(catInstall).rejects.toThrow()

    // `cat` fetch is still held; demanding python's payload must still complete immediately.
    await ctx.app.lazyCalls[0]!.materialize(
      '/usr/local/lib/python3.15/os.py',
      new AbortController().signal,
    )
    expect(await ctx.app.session.status()).toMatchObject({ installed: 1, pending: 1, failed: 0 })
  } finally {
    await ctx.close()
  }
})

test('automatic fills leave on-demand programs idle across a switch and share explicit demand', async () => {
  const ctx = await openDeferredProvision([PYTHON, 'grep', 'jq'], {
    held: ['grep'],
    onDemand: ['grep', 'jq'],
    stdlib: true,
  })
  const { app, fetches } = ctx
  const { session } = app
  try {
    const files = await pendingFiles(app)
    const before = await session.status()
    app.boots[0]!.consoleHandle.pushOutput(PROMPT)
    await session.console.ready
    await waitForInstalled(session, 1)
    const idle = await session.status()
    expect(idle.generation).not.toBe(before.generation)
    expect(idle).toMatchObject({ total: 3, pending: 0, onDemand: 2, failed: 0 })
    expect(formatStatusLines(idle)).toContain('0 pending, 0 failed, 2 on demand')
    expect(fetches.started).toEqual([PYTHON, PYTHON_STDLIB_KEY])
    const demand = app.pendingCalls[0]!.handler(files.get('grep')!, new AbortController().signal)
    const install = session.installProgram('grep')
    await fetches.waitStarted('grep')
    expect(await session.status()).toMatchObject({ pending: 1, onDemand: 1 })
    expect(session.listPrograms().map((entry) => entry.state.kind)).toEqual([
      'installed',
      'pending',
      'on-demand',
    ])
    fetches.release()
    await Promise.all([demand, install])
    expect(fetches.started).toEqual([PYTHON, PYTHON_STDLIB_KEY, 'grep'])
    expect(await session.status()).toMatchObject({ installed: 2, pending: 0, onDemand: 1 })
  } finally {
    await ctx.close()
  }
})

test('an explicit install follows the new pending file when its original moves during download', async () => {
  const ctx = await openDeferredProvision([PYTHON, GREP], {
    held: [GREP, PYTHON_STDLIB_KEY],
    onDemand: [GREP],
    stdlib: true,
  })
  const { app, fetches } = ctx
  const { session, disk } = app
  try {
    app.boots[0]!.consoleHandle.pushOutput(PROMPT)
    await fetches.waitStarted(PYTHON_STDLIB_KEY)
    const demand = session.installProgram(GREP)
    await fetches.waitStarted(GREP)
    const before = await session.status()
    const base = imagePath(before.generation)
    await rooted(await disk, async (root) => {
      await root.rename(base + PROGRAM, MOVED)
      await root.unlink(base + ALIAS)
    })
    fetches.release(PYTHON_STDLIB_KEY)
    await session.installProgram(PYTHON)
    const next = await session.status()
    expect(next.generation).not.toBe(before.generation)
    expect(next).toMatchObject({ pending: 1, onDemand: 0, held: [] })
    // A live hold stays on disk but is not eligible for cleanup in this boot.
    await rooted(await disk, async (root) => {
      expect(await management(root, next.generation)).toEqual([before.generation])
    })
    fetches.release()
    await demand
    expect(fetches.started.filter((name) => name === GREP)).toHaveLength(1)
    await rooted(await disk, async (root) => {
      expect(decode((await root.readFile(MOVED)).bytes)).toBe(GREP)
      expect(decode((await root.readFile(imagePath(next.generation) + PROGRAM)).bytes)).toBe(GREP)
    })
  } finally {
    await ctx.close()
  }
})
