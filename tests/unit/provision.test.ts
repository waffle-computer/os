import { afterEach, expect, spyOn, test } from 'bun:test'
import { BootOutcomeKind, type PendingFile } from '@waffle-os/runtime'
import { imagePath, PYTHON, PYTHON_STDLIB_KEY, type Unit } from '../../src/session/catalog'
import { decode, rooted } from '../../src/session/disk'
import type { Payload } from '../../src/session/download'
import { nextFill } from '../../src/session/provision'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { archiveUrl, programs, setPayloadUrl } from './fixtures/pending'
import { consolePrompt, endQuiet, startOver } from './fixtures/start'

const payload = (name: string): Payload => ({ unit: { name } as Unit, bytes: new Uint8Array() })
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

/** A turn of the event loop, which also comes while the timers stand still. */
async function nextTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

async function flushTurns(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await nextTurn()
}

async function waitForInstalled(
  session: ReturnType<typeof programs>['session'],
  expected: number,
): Promise<void> {
  for (let turn = 0; turn < 20_000; turn++) {
    if ((await session.status()).installed === expected) return
    await nextTurn()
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
    readonly stdlib?: boolean
  } = {},
) {
  const app = programs(...units)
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
      decode((await root.readFile(`${imagePath(status.generation)}/Lib/os.py`)).bytes),
    )
    expect(osPy).toContain('posix')
  } finally {
    await ctx.close()
  }
})

test('the first prompt downloads the small first commands, and the rest follow once the start is over', async () => {
  const ctx = await openDeferredProvision(['grep', 'cat', 'jq'])
  try {
    expect(await consolePrompt(ctx.app)).toBe(ShellReadiness.Ready)
    await waitForInstalled(ctx.app.session, 1)
    expect(ctx.fetches.started).toEqual(['cat'])

    endQuiet()
    await waitForInstalled(ctx.app.session, ctx.app.platform.image.units.length)
    expect(ctx.fetches.started.toSorted()).toEqual(['cat', 'grep', 'jq'])
  } finally {
    await ctx.close()
  }
})

test('a program asked for at the first prompt downloads at once and alone', async () => {
  const ctx = await openDeferredProvision(['grep', 'jq', 'sort'], { held: ['jq', 'sort'] })
  try {
    await consolePrompt(ctx.app)
    await ctx.app.session.installProgram('grep')
    expect(ctx.fetches.started).toEqual(['grep'])
  } finally {
    await ctx.close()
  }
})

test('a program asked for later downloads at once beside four that hold every background place', async () => {
  const held = ['cut', 'head', 'sort', 'tail', 'tar']
  const ctx = await openDeferredProvision(held.concat('grep', 'jq'), { held })
  try {
    await startOver(ctx.app)
    await flushTurns()
    expect(ctx.fetches.started).toEqual(held.slice(0, 4))

    await ctx.app.session.installProgram('jq')
    expect(ctx.fetches.started).toEqual(held.slice(0, 4).concat('jq'))
    ctx.fetches.release()
    await waitForInstalled(ctx.app.session, held.length + 2)
  } finally {
    await ctx.close()
  }
})

test('a cancelled request does not hold up another one that waits for a place', async () => {
  const background = ['cut', 'head', 'sort', 'tail']
  const asked = ['cat', 'date', 'dd', 'env']
  const held = background.concat(asked)
  const ctx = await openDeferredProvision(held.concat('grep', 'jq'), { held })
  const { session } = ctx.app
  try {
    await startOver(ctx.app)
    // `cat` is a first command, so it takes one of the background places until it is asked for.
    const requests = asked.concat('sort').map((name) => session.installProgram(name))
    await flushTurns()
    const cancel = new AbortController()
    const grep = session.installProgram('grep')
    const jq = session.installProgram('jq', cancel.signal).catch((error: unknown) => error)
    await flushTurns()
    expect(ctx.fetches.started).not.toContain('grep')
    cancel.abort(new Error('interrupted'))
    expect(String(await jq)).toContain('interrupted')

    ctx.fetches.release('date')
    ctx.fetches.release('dd')
    await grep
    ctx.fetches.release()
    await Promise.all(requests)
  } finally {
    await ctx.close()
  }
})

test('closing after the prompt and before the start is over leaves the rest alone', async () => {
  const ctx = await openDeferredProvision(['grep', 'cat'])
  try {
    await consolePrompt(ctx.app)
    await waitForInstalled(ctx.app.session, 1)
    const closed = ctx.app.session.close()
    endQuiet()
    await closed
    await flushTurns()
    expect(ctx.fetches.started).toEqual(['cat'])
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
    await startOver(resetCtx.app)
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
    await ctx.app.lazyCalls[0]!.materialize('/Lib/os.py', new AbortController().signal)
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

    await startOver(ctx.app)
    await waitForInstalled(ctx.app.session, 2)
    expect(ctx.fetches.started.toSorted()).toEqual(['cat', 'grep'])
  } finally {
    await ctx.close()
  }
})

async function startPythonDemandAcrossReadiness(
  ctx: Awaited<ReturnType<typeof openDeferredProvision>>,
): Promise<{ readonly read: Promise<void> }> {
  const read = ctx.app.lazyCalls[0]!.materialize('/Lib/os.py', new AbortController().signal)
  await ctx.fetches.waitStarted(PYTHON_STDLIB_KEY)
  expect(await consolePrompt(ctx.app)).toBe(ShellReadiness.Ready)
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
    endQuiet()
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
    endQuiet()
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
    await ctx.app.lazyCalls[0]!.materialize('/Lib/os.py', new AbortController().signal)
    expect(await ctx.app.session.status()).toMatchObject({ installed: 1, pending: 1, failed: 0 })
  } finally {
    await ctx.close()
  }
})
