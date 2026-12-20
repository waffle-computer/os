import { afterEach, expect, spyOn, test } from 'bun:test'
import { BootOutcomeKind, type PendingFile } from '@waffle-os/runtime'
import { imagePath, PYTHON, PYTHON_STDLIB_KEY, type Unit } from '../../src/session/catalog'
import { decode, encode, rooted } from '../../src/session/disk'
import type { Payload } from '../../src/session/download'
import { nextFill } from '../../src/session/provision'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { archiveUrl, programs, setPayloadUrl } from './fixtures/pending'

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
): {
  readonly started: string[]
  release(): void
} {
  const nameByUrl = new Map<string, string>()
  for (const unit of app.platform.image.units) {
    nameByUrl.set(app.platform.image.urls[unit.name]!, unit.name)
  }
  for (const [key, descriptor] of Object.entries(app.platform.image.payloads)) {
    nameByUrl.set(descriptor.url, key)
  }
  const gates = new Map(Array.from(heldNames, (name) => [name, Promise.withResolvers<void>()]))
  const started: string[] = []
  const native = globalThis.fetch
  const intercepted = async (...args: Parameters<typeof native>) => {
    const url = requestUrl(args[0])
    const label = nameByUrl.get(url)
    if (label) {
      started.push(label)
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
    release() {
      for (const gate of gates.values()) gate.resolve()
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
  options: { readonly held?: readonly string[]; readonly stdlib?: boolean } = {},
) {
  const app = programs(...units)
  if (options.stdlib) setPayloadUrl(app.platform.image, PYTHON_STDLIB_KEY, archiveUrl)
  const fetches = trackFetches(app, new Set(options.held ?? []))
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

    ctx.app.boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
    expect(await ctx.app.session.console.ready).toBe(ShellReadiness.Ready)
    await waitForInstalled(ctx.app.session, 2)
    expect(ctx.fetches.started.toSorted()).toEqual(['cat', 'grep'])
  } finally {
    await ctx.close()
  }
})
