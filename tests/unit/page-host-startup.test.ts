import { expect, jest, mock, spyOn, test } from 'bun:test'
import { PageLoad } from '../../scripts/update-contract'
import { FailedLoad } from '../../src/session/load'
import type { Session } from '../../src/session/session'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { AssetLoadError } from '../../src/terminal/asset'
import { consoleTarget } from '../../src/ui/console'
import { desktopTarget } from '../../src/ui/desktop'
import { createShellHost, UPDATE_PROOF_LIMIT_MS } from '../../src/ui/page-host'
import { NOTICE, Recovery, RecoveryBanner } from '../../src/ui/recovery'
import { SessionStart } from '../../src/ui/session-start'
import { fakeFetch, markBuiltPage, missingFrom } from './fixtures/built-page'
import { consolePage } from './fixtures/console-page'
import {
  createStubSession,
  desktopPage,
  fakePrepared,
  openControlledFakeTerminal,
  prepareControlledFakeTerminal,
  openFakeTerminal,
  setFakeTerminalOpener,
  setFakeTerminalPreparer,
} from './fixtures/desktop'
import { changed, encode, follower } from './fixtures/terminal-view'
import { type FakeElement, FakeEvent } from './wm/fake-dom'

await mock.module('../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

const ConsoleScenario = {
  ResolvedImport: 'after fast session import already resolved',
  RejectedImport: 'when fast session import also rejected',
  LateResolvedImport: 'before the session import resolves',
  LateRejectedImport: 'before the session import rejects',
} as const

const ShutdownScenario = {
  FastResolved: 'during delayed console with fast resolved session import',
  PendingLateReject: 'during delayed console with pending import that rejects late',
  RejectedConsole: 'during delayed console that rejects alongside a rejecting import',
  ConsoleRejectedFirst: 'after the console rejected and while the import is still pending',
} as const

async function withUnhandledGuard<T>(run: () => Promise<T>): Promise<T> {
  const unhandled: unknown[] = []
  const listener = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', listener)
  try {
    const result = await run()
    await Promise.resolve()
    await Bun.sleep(0)
    expect(unhandled).toEqual([])
    return result
  } finally {
    process.off('unhandledRejection', listener)
  }
}

function createTrackedSession(events: string[]): Session {
  return createStubSession(
    { phase: Phase.Closed },
    {
      onResize: () => events.push('resize'),
      onClose: () => events.push('close'),
      onOpen: () => events.push('open'),
    },
  )
}

function delayedConsole(events: string[]) {
  const gate = Promise.withResolvers<void>()
  let disposed = 0
  setFakeTerminalOpener(async (mount, port) => {
    events.push('console-start')
    await gate.promise
    const view = await openFakeTerminal(mount, port)
    events.push('console-ready')
    const dispose = view.dispose.bind(view)
    return Object.assign(view, {
      dispose() {
        disposed++
        events.push('console-dispose')
        dispose()
      },
    })
  })
  return {
    resolve: () => gate.resolve(),
    reject: (error: unknown) => gate.reject(error),
    get disposed() {
      return disposed
    },
  }
}

function spySessionLoad(load: (signal: AbortSignal) => Promise<Session>) {
  const open = SessionStart.prototype.open
  const spy = spyOn(SessionStart.prototype, 'open')
  spy.mockImplementation(function (this: SessionStart) {
    return open.call(this, load)
  })
  return spy
}

function startDelayedHost(
  load: (ctx: {
    readonly events: string[]
    readonly session: Session
    readonly pendingImport: PromiseWithResolvers<Session>
    readonly signal: AbortSignal
  }) => Promise<Session>,
  consoleFiles: readonly string[] = [],
) {
  const events: string[] = []
  const page = desktopPage()
  if (consoleFiles.length) markBuiltPage(PageLoad.TextTerminal, consoleFiles)
  const session = createTrackedSession(events)
  const consoleGate = delayedConsole(events)
  const pendingImport = Promise.withResolvers<Session>()
  const loadSpy = spySessionLoad((signal) => load({ events, session, pendingImport, signal }))
  const host = createShellHost({ roots: page.roots, target: consoleTarget })
  const attachment = host.attach(page.slots, consoleTarget.defaults)
  const starting = host.start()
  return {
    attachment,
    events,
    page,
    session,
    consoleGate,
    pendingImport,
    host,
    starting,
    async cleanup() {
      consoleGate.resolve()
      pendingImport.resolve(session)
      await host.shutdown()
      loadSpy.mockRestore()
      setFakeTerminalOpener()
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
}

function expectNeverConnected({ session, events, host }: ReturnType<typeof startDelayedHost>) {
  expect(session.onChange).toBeUndefined()
  expect(events).not.toContain('resize')
  expect(events).not.toContain('open')
  expect(host.signal.aborted).toBe(true)
}

test('session import overlaps console opening and waits for geometry before boot', async () => {
  await withUnhandledGuard(async () => {
    let loadCalls = 0
    const ctx = startDelayedHost(async ({ events, session }) => {
      loadCalls++
      events.push('import-resolved')
      return session
    })
    try {
      // Import starts concurrently before console initialization finishes.
      expect(ctx.host.start()).toBe(ctx.starting)
      expect(loadCalls).toBe(1)
      await Promise.resolve()
      await Bun.sleep(0)
      expect(ctx.events).toEqual(['console-start', 'import-resolved'])
      expect(ctx.session.onChange).toBeUndefined()

      ctx.consoleGate.resolve()
      await ctx.starting
      expect(ctx.events).toEqual([
        'console-start',
        'import-resolved',
        'console-ready',
        'resize',
        'open',
      ])
      expect(ctx.session.onChange).toBeDefined()
      expect(ctx.session.desktop).toBeUndefined()
    } finally {
      await ctx.cleanup()
    }
  })
})

test('Console drops early typing when following and rejoining in the same turn', async () => {
  const { session, presence, boots } = await follower()
  await using page = consolePage(session)
  page.attach()
  await page.start()
  expect(session.state.phase).toBe(Phase.Booting)
  page.type('old command\r')
  const ready = changed(session, () => session.state.phase === Phase.Ready)
  presence.follow()
  presence.rejoin()
  await ready

  const { consoleHandle } = boots[0]!
  consoleHandle.pushOutput(encode(LINE_EDITOR_READS))
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  page.type('new command\r')
  // The final write waits for all preceding input to reach the PTY.
  await session.writeInput(encode('last\r'))
  expect(consoleHandle.writes).toEqual([encode('new command\r'), encode('last\r')])
})

test('Desktop replaces its early field and keeps the prepared terminal on immediate rejoin', async () => {
  const { session, presence, opened } = await follower()
  const page = desktopPage()
  const target = desktopTarget()
  const host = createShellHost({ roots: page.roots, target })
  using startup = spySessionLoad(async () => session)
  try {
    host.attach(page.slots, target.defaults)
    await host.start()
    const field = page.roots.terminal.querySelector('textarea')!
    const prepared = document.getElementsByClassName('wos-terminal-mount')[0]!
    page.type('old command\r')
    presence.follow()
    presence.rejoin(false)
    await opened
    expect(session.state.phase).toBe(Phase.Booting)
    expect(field.isConnected).toBe(false)
    expect(prepared.isConnected).toBe(true)
    page.type('new command\r')
    expect(startup).toHaveBeenCalledTimes(1)
  } finally {
    await host.shutdown()
  }
})

test('a failed replacement rolls back and leaves the running Console available to reattach', async () => {
  const ctx = startDelayedHost(async ({ session }) => session)
  const { page, session, host, attachment } = ctx
  const { roots, slots } = page
  const lifetime = new AbortController()
  try {
    ctx.consoleGate.resolve()
    await ctx.starting
    const connected = session.onChange
    const field = roots.terminal.querySelector('textarea')!
    const question = session.confirmations!.confirmReset(lifetime.signal)
    attachment.dispose()
    expect(await question).toBe(false)
    let failedBinding: AbortSignal | undefined
    const broken = () =>
      host.attach(slots, {
        ...consoleTarget.defaults,
        prompts(context, signal) {
          failedBinding = signal
          consoleTarget.defaults.prompts(context, signal)
          throw new Error('Prompt mount failed')
        },
      })
    expect(broken).toThrow('Prompt mount failed')
    expect(failedBinding?.aborted).toBe(true)
    expect(roots.stage.inert).toBe(true)
    expect(slots.touchKeys.hasAttribute('data-wos-touch')).toBe(false)

    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    host.attach(slots, consoleTarget.defaults)
    expect(document.activeElement).toBe(outside)
    expect(roots.terminal.querySelector('textarea')).toBe(field)
    expect(session.onChange).toBe(connected)
    const next = session.confirmations!.confirmReset(lifetime.signal)
    const guest = field as unknown as FakeElement
    guest.focus()
    expect(guest.dispatchEvent(new FakeEvent('keydown', { code: 'Enter', key: 'Enter' }))).toBe(
      true,
    )
    expect(guest.dispatchEvent(new FakeEvent('keydown', { code: 'Escape', key: 'Escape' }))).toBe(
      false,
    )
    expect(await next).toBe(false)
    expect(ctx.events.filter((event) => event === 'open')).toHaveLength(1)
  } finally {
    lifetime.abort()
    await ctx.cleanup()
  }
})

test('retry keeps the Console view and retires update evidence from the first import', async () => {
  const late = Promise.withResolvers<boolean>()
  let attempts = 0
  const ctx = startDelayedHost(async ({ session }) => {
    if (++attempts === 1) throw missingSession(late.promise)
    return session
  })
  try {
    ctx.consoleGate.resolve()
    await ctx.starting
    const field = ctx.page.roots.terminal.querySelector('textarea')
    expect(field).not.toBeNull()
    expect(ctx.page.button()?.textContent).toBe('Retry')
    ctx.page.button()!.click()
    late.resolve(true)
    await Bun.sleep(0)
    expect(attempts).toBe(2)
    expect(ctx.page.banner()).toBeUndefined()
    expect(ctx.page.roots.terminal.querySelector('textarea')).toBe(field)
    expect(ctx.events).toEqual(['console-start', 'console-ready', 'resize', 'open'])
  } finally {
    late.resolve(false)
    await ctx.cleanup()
  }
})

test('Console reports page errors in the bar and keeps recovery actions available', async () => {
  const ctx = startDelayedHost(async ({ session }) => session)
  const { page, session } = ctx
  try {
    ctx.consoleGate.resolve()
    await ctx.starting
    const main = page.roots.main as unknown as FakeElement
    const title = () => main.findFirst((el) => el.className === 'wos-confirm-title')?.textContent
    session.onOutputError!(new Error('Output failed'))
    expect(page.banner()).toBe(NOTICE)
    expect(title()).toBe('Output failed')
    session.onSaveError!('Could not save.')
    expect(title()).toBe('Could not save.')
    page.button()!.click()
    expect(page.banner()).toBeUndefined()

    Object.assign(session, { state: { phase: Phase.Failed, message: 'Boot failed.' } })
    session.onChange!(session.state)
    session.onOutputError!(new Error('Late output'))
    expect(page.banner()).toBe(RecoveryBanner.Error)
    expect(title()).toBe('Boot failed.')
    expect(page.button()?.textContent).toBe('Retry')
    page.button()!.click()
    expect(ctx.events.filter((event) => event === 'open')).toHaveLength(2)
    Object.assign(session, { state: { phase: Phase.Closed } })
  } finally {
    await ctx.cleanup()
  }
})

test('delayed console observes fast session import failure immediately and defers banner until console opens', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDelayedHost(async ({ events }) => {
      events.push('import-rejected')
      throw new Error('Cross-origin isolation missing')
    })
    try {
      await Promise.resolve()
      await Bun.sleep(0)
      expect(ctx.events).toEqual(['console-start', 'import-rejected'])

      ctx.consoleGate.resolve()
      await ctx.starting
      expect(ctx.events).toEqual(['console-start', 'import-rejected', 'console-ready'])
      expect(ctx.page.button()?.textContent).toBe('Retry')
    } finally {
      await ctx.cleanup()
    }
  })
})

test.each(Object.values(ConsoleScenario))(
  'rejected console initialization settles with no terminals dereference %s',
  async (scenario) => {
    await withUnhandledGuard(async () => {
      const ctx = startDelayedHost(async ({ events, session, pendingImport }) => {
        events.push('import-start')
        if (scenario === ConsoleScenario.ResolvedImport) return session
        if (scenario === ConsoleScenario.RejectedImport) throw new Error('Import failed early')
        return pendingImport.promise
      })
      try {
        await Promise.resolve()
        await Bun.sleep(0)
        // Watched from the start: some of these settle before the late import does.
        const failed = ctx.starting.then(
          () => undefined,
          (error: unknown) => error,
        )
        ctx.consoleGate.reject(new Error('Ghostty init failed'))
        await Bun.sleep(0)
        if (scenario === ConsoleScenario.LateResolvedImport) ctx.pendingImport.resolve(ctx.session)
        if (scenario === ConsoleScenario.LateRejectedImport)
          ctx.pendingImport.reject(new Error('Import failed late'))
        expect(String(await failed)).toContain('Ghostty init failed')
        expectNeverConnected(ctx)
        expect(ctx.page.roots.terminal.querySelector('textarea')).toBeNull()
      } finally {
        await ctx.cleanup()
      }
    })
  },
)

test.each(Object.values(ShutdownScenario))(
  'shutdown() mid-flight settles cleanly without connecting session %s',
  async (scenario) => {
    await withUnhandledGuard(async () => {
      const ctx = startDelayedHost(async ({ events, session, pendingImport }) => {
        events.push('import-start')
        if (scenario === ShutdownScenario.FastResolved) return session
        return pendingImport.promise
      })
      try {
        await Promise.resolve()
        await Bun.sleep(0)
        if (scenario === ShutdownScenario.ConsoleRejectedFirst) {
          ctx.consoleGate.reject(new Error('Console failed before shutdown'))
          await Bun.sleep(0)
        }
        const closing = ctx.host.shutdown()
        if (scenario === ShutdownScenario.RejectedConsole) {
          ctx.consoleGate.reject(new Error('Console failed after shutdown'))
          ctx.pendingImport.reject(new Error('Import failed after shutdown'))
        } else {
          ctx.consoleGate.resolve()
        }
        await Promise.all([closing, ctx.starting])
        if (scenario === ShutdownScenario.PendingLateReject) {
          ctx.pendingImport.reject(new Error('Import rejected after shutdown settled'))
        }
        const opened =
          scenario === ShutdownScenario.FastResolved ||
          scenario === ShutdownScenario.PendingLateReject
        expect(ctx.consoleGate.disposed).toBe(opened ? 1 : 0)
        expectNeverConnected(ctx)
      } finally {
        await ctx.cleanup()
      }
    })
  },
)

test('verified FailedLoad shows Reload immediately and survives late console completion', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDelayedHost(async ({ events }) => {
      events.push('import-failed-load')
      throw new FailedLoad(
        new Error('Failed to fetch dynamically imported module'),
        Promise.resolve(true),
      )
    })
    try {
      await Promise.resolve()
      await Bun.sleep(0)
      expect(ctx.page.button()?.textContent).toBe('Reload')

      ctx.consoleGate.resolve()
      await ctx.starting
      expect(ctx.events).toEqual(['console-start', 'import-failed-load', 'console-ready'])
      expect(ctx.page.button()?.textContent).toBe('Reload')
      expect(ctx.host.signal.aborted).toBe(false)
    } finally {
      await ctx.cleanup()
    }
  })
})

async function runFailedLoadWithConsoleRejection(verifiedResult: boolean): Promise<void> {
  const verified = Promise.withResolvers<boolean>()
  const ctx = startDelayedHost(async ({ events }) => {
    events.push('import-failed-load')
    throw new FailedLoad(new Error('Stale bundle chunk'), verified.promise)
  })
  try {
    await Promise.resolve()
    await Bun.sleep(0)
    ctx.consoleGate.reject(new Error('Ghostty init failed'))
    await Promise.resolve()
    await Bun.sleep(0)
    expect(ctx.host.signal.aborted).toBe(false)

    verified.resolve(verifiedResult)
    if (verifiedResult) {
      await ctx.starting
      expect(ctx.page.button()?.textContent).toBe('Reload')
      expect(ctx.host.signal.aborted).toBe(false)
      return
    }
    await expect(ctx.starting).rejects.toThrow('Ghostty init failed')
    expect(ctx.host.signal.aborted).toBe(true)
  } finally {
    verified.resolve(false)
    await ctx.cleanup()
  }
}

test.each([true, false])(
  'FailedLoad with console rejection during verification settles cleanly (verified=%s)',
  (verifiedResult) => withUnhandledGuard(() => runFailedLoadWithConsoleRejection(verifiedResult)),
)

test('a console that fails before an expired import still leads to Reload', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDelayedHost(({ pendingImport }) => pendingImport.promise)
    try {
      ctx.consoleGate.reject(new Error('Ghostty init failed'))
      await Bun.sleep(0)
      expect(ctx.host.signal.aborted).toBe(false)
      expect(ctx.page.banner()).toBe(RecoveryBanner.Waiting)
      expect(ctx.page.status.textContent).toContain('The terminal could not open.')

      const stale = new Error('Stale bundle chunk')
      ctx.pendingImport.reject(new FailedLoad(stale, Promise.resolve(true)))
      await ctx.starting
      expect(ctx.page.button()?.textContent).toBe('Reload')
      expect(ctx.host.signal.aborted).toBe(false)
      expect(ctx.host.visibleLines()).toEqual([])
    } finally {
      await ctx.cleanup()
    }
  })
})

function missingConsoleFile(verified: Promise<boolean>, late?: Promise<boolean>) {
  return new FailedLoad(new Error('Ghostty download failed'), verified, late)
}

test("the console's own missing file leads to one Reload without the session", async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDelayedHost(({ pendingImport }) => pendingImport.promise)
    const offered = spyOn(Recovery.prototype, 'updated')
    try {
      ctx.consoleGate.reject(missingConsoleFile(Promise.resolve(true)))
      await ctx.starting
      expect(ctx.page.button()?.textContent).toBe('Reload')
      expect(offered).toHaveBeenCalledTimes(1)
      expect(offered.mock.calls[0]?.[0]).toContain('Ghostty download failed')

      const stale = new Error('Stale bundle chunk')
      ctx.pendingImport.reject(new FailedLoad(stale, Promise.resolve(true)))
      await Bun.sleep(0)
      expect(offered).toHaveBeenCalledTimes(1)
      expect(ctx.host.signal.aborted).toBe(false)
    } finally {
      offered.mockRestore()
      await ctx.cleanup()
    }
  })
})

const EMULATOR = '/assets/ghostty-vt-ejKoQTsH.wasm'

/** The console's emulator did not arrive. Its check is held until `answer`. */
function startWithMissingEmulator(load: Parameters<typeof startDelayedHost>[0]) {
  const ctx = startDelayedHost(load, [EMULATOR])
  const url = location.origin + EMULATOR
  const reply = Promise.withResolvers<Response>()
  const checks: (AbortSignal | null | undefined)[] = []
  const request = spyOn(globalThis, 'fetch').mockImplementation(
    fakeFetch((_url, init) => {
      checks.push(init.signal)
      return reply.promise
    }),
  )
  return {
    ...ctx,
    checks,
    fail: () =>
      ctx.consoleGate.reject(
        new AssetLoadError(new Error('Emulator download failed'), [Promise.resolve(url)]),
      ),
    answer: () => reply.resolve(missingFrom(url)),
    async cleanup() {
      reply.resolve(new Response(null, { status: 503 }))
      await ctx.cleanup()
      request.mockRestore()
    },
  }
}

/** The host gives up on the check for now, and hands the failure over with it. */
async function takeFailedStart({
  host,
  starting,
}: Pick<ReturnType<typeof startDelayedHost>, 'host' | 'starting'>) {
  const failure = await starting.then(
    () => undefined,
    (error: unknown) => error,
  )
  const failed = host.takeFailedStart()
  if (!failed) throw new Error('The host kept no failure')
  expect(failed.error).toBe(failure)
  expect(host.takeFailedStart()).toBeUndefined()
  return failed
}

function missingSession(late: Promise<boolean>) {
  return new FailedLoad(new Error('Stale bundle chunk'), Promise.resolve(false), late)
}

test.each(['session', 'console'] as const)(
  'the check of the %s outlives a failed start until the failure is taken down',
  async (proof) => {
    await withUnhandledGuard(async () => {
      const session = Promise.withResolvers<boolean>()
      const console = Promise.withResolvers<boolean>()
      const imports: AbortSignal[] = []
      const ctx = startDelayedHost(async ({ signal }) => {
        imports.push(signal)
        throw missingSession(session.promise)
      })
      try {
        await Bun.sleep(0)
        ctx.consoleGate.reject(missingConsoleFile(Promise.resolve(false), console.promise))
        const failed = await takeFailedStart(ctx)
        await ctx.host.shutdown()
        expect(String(failed.error)).toContain('Ghostty download failed')
        expect(imports[0]?.aborted).toBe(false)
        const checks = { session, console }
        checks[proof].resolve(true)
        expect(await failed.late).toBe(true)
        failed.stop()
        expect(imports[0]?.aborted).toBe(true)
        expectNeverConnected(ctx)
      } finally {
        session.resolve(false)
        console.resolve(false)
        await ctx.cleanup()
      }
    })
  },
)

test('an import that failed just before the limit is still checked', async () => {
  await withUnhandledGuard(async () => {
    const verified = Promise.withResolvers<boolean>()
    const ctx = startDelayedHost(({ pendingImport }) => pendingImport.promise)
    try {
      jest.useFakeTimers()
      ctx.consoleGate.reject(new Error('Ghostty init failed'))
      await flushMicrotasks()
      jest.advanceTimersByTime(UPDATE_PROOF_LIMIT_MS - 1)
      ctx.pendingImport.reject(new FailedLoad(new Error('Stale bundle chunk'), verified.promise))
      await flushMicrotasks()
      jest.advanceTimersByTime(1)
      await flushMicrotasks()
      expect(ctx.host.signal.aborted).toBe(false)
      verified.resolve(true)
      await ctx.starting
      expect(ctx.page.button()?.textContent).toBe('Reload')
    } finally {
      jest.useRealTimers()
      verified.resolve(false)
      await ctx.cleanup()
    }
  })
})

test('shutdown cancels the check of the console', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startWithMissingEmulator(async ({ session }) => session)
    try {
      ctx.fail()
      await Bun.sleep(0)
      expect(ctx.checks.map((check) => check?.aborted)).toEqual([false])
      await Promise.all([ctx.host.shutdown(), ctx.starting])
      expect(ctx.checks.map((check) => check?.aborted)).toEqual([true])
      ctx.answer()
      await Bun.sleep(0)
      expect(ctx.page.button()).toBeUndefined()
      expectNeverConnected(ctx)
    } finally {
      await ctx.cleanup()
    }
  })
})

test('shutdown cancels the checks of a failed start that nobody took', async () => {
  await withUnhandledGuard(async () => {
    const imports: AbortSignal[] = []
    const ctx = startDelayedHost(async ({ signal }) => {
      imports.push(signal)
      throw missingSession(new Promise(() => {}))
    })
    try {
      ctx.consoleGate.reject(new Error('Ghostty init failed'))
      await ctx.starting.catch(() => {})
      expect(imports[0]?.aborted).toBe(false)
      await ctx.host.shutdown()
      expect(imports[0]?.aborted).toBe(true)
    } finally {
      await ctx.cleanup()
    }
  })
})

test.each([true, false])(
  'the wait for an update leaves no timer behind when it ends early (updated=%s)',
  async (updated) => {
    await withUnhandledGuard(async () => {
      const ctx = startDelayedHost(({ pendingImport }) => pendingImport.promise)
      const settled = ctx.starting.catch(() => {})
      try {
        jest.useFakeTimers()
        const idle = jest.getTimerCount()
        ctx.consoleGate.reject(new Error('Ghostty init failed'))
        await flushMicrotasks()
        expect(jest.getTimerCount()).toBe(idle + 1)
        const stale = new Error('Stale bundle chunk')
        ctx.pendingImport.reject(new FailedLoad(stale, Promise.resolve(updated)))
        await settled
        expect(jest.getTimerCount()).toBe(idle)
      } finally {
        jest.useRealTimers()
        await ctx.cleanup()
      }
    })
  },
)

test('a stalled import cannot hide a console failure or replace its recovery', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDelayedHost(({ pendingImport }) => pendingImport.promise)
    const offered = spyOn(Recovery.prototype, 'updated')
    let failure: unknown
    const failed = ctx.starting.catch((error: unknown) => {
      failure = error
    })
    try {
      jest.useFakeTimers()
      ctx.consoleGate.reject(new Error('Ghostty init failed'))
      await flushMicrotasks()
      expect(ctx.page.banner()).toBe(RecoveryBanner.Waiting)

      jest.advanceTimersByTime(UPDATE_PROOF_LIMIT_MS - 1)
      await flushMicrotasks()
      expect(failure).toBeUndefined()
      expect(ctx.host.signal.aborted).toBe(false)

      jest.advanceTimersByTime(1)
      await failed
      expect(String(failure)).toContain('Ghostty init failed')
      expect(ctx.page.banner()).toBeUndefined()
      expectNeverConnected(ctx)

      const stale = new Error('Stale bundle chunk')
      ctx.pendingImport.reject(new FailedLoad(stale, Promise.resolve(true)))
      await flushMicrotasks()
      expect(offered).not.toHaveBeenCalled()
      expect(ctx.page.banner()).toBeUndefined()
    } finally {
      jest.useRealTimers()
      offered.mockRestore()
      await ctx.cleanup()
    }
  })
})

test('immediate attach skips conceal -> reveal churn while preserving detach/reattach concealment', async () => {
  const page = desktopPage()
  const stage = page.roots.stage as unknown as {
    inert: boolean
    style: { visibility?: string; width?: string; height?: string }
    getBoundingClientRect: () => { left: number; top: number; width: number; height: number }
  }
  const inertHistory: boolean[] = []
  let inertValue = false
  Object.defineProperty(stage, 'inert', {
    get: () => inertValue,
    set: (next: boolean) => {
      inertValue = next
      inertHistory.push(next)
    },
  })
  let rectReads = 0
  stage.getBoundingClientRect = () => {
    rectReads++
    return { left: 0, top: 0, width: 1200, height: 800 }
  }

  const host = createShellHost({ roots: page.roots, target: consoleTarget }, { conceal: false })
  expect(inertHistory).toEqual([])
  expect(stage.style.visibility).toBeUndefined()
  expect(rectReads).toBe(0)

  const attached = host.attach(page.slots, consoleTarget.defaults)
  expect(inertHistory).toEqual([])
  expect(stage.inert).toBe(false)

  attached.dispose()
  expect(inertHistory).toEqual([true])
  expect(stage.style.visibility).toBe('hidden')

  const reattached = host.attach(page.slots, consoleTarget.defaults)
  expect(inertHistory).toEqual([true, false])
  expect(stage.inert).toBe(false)
  reattached.dispose()
  await host.shutdown()
})

test('detached PageHost still conceals stage immediately and ShellWm dedupes unchanged ResizeObserver entries', async () => {
  const page = desktopPage()
  const stage = page.roots.stage as unknown as {
    inert: boolean
    getBoundingClientRect: () => { left: number; top: number; width: number; height: number }
  }
  let rect = { left: 0, top: 0, width: 1200, height: 800 }
  let rectReads = 0
  stage.getBoundingClientRect = () => {
    rectReads++
    return rect
  }
  let resizeCallback: ((entries: ResizeObserverEntry[]) => void) | undefined
  class SpyResizeObserver {
    constructor(callback: (entries: ResizeObserverEntry[]) => void) {
      resizeCallback = callback
    }
    observe() {}
    disconnect() {}
  }
  Object.assign(globalThis, { ResizeObserver: SpyResizeObserver })

  const target = desktopTarget()
  const host = createShellHost({ roots: page.roots, target })
  expect(stage.inert).toBe(true)

  const attached = host.attach(page.slots, target.defaults)
  expect(stage.inert).toBe(false)
  const readsAfterAttach = rectReads

  // Unchanged initial ResizeObserver delivery must be skipped without re-measuring stage.
  resizeCallback?.([
    {
      borderBoxSize: [{ inlineSize: 1200, blockSize: 800 }],
      contentRect: { width: 1200, height: 800 },
    } as unknown as ResizeObserverEntry,
  ])
  expect(rectReads).toBe(readsAfterAttach)

  // Changed stage size must trigger a re-measurement.
  rect = { left: 0, top: 0, width: 1200, height: 760 }
  resizeCallback?.([
    {
      borderBoxSize: [{ inlineSize: 1200, blockSize: 760 }],
      contentRect: { width: 1200, height: 760 },
    } as unknown as ResizeObserverEntry,
  ])
  expect(rectReads).toBe(readsAfterAttach + 1)

  attached.dispose()
  await host.shutdown()
})

/** Desktop mode, whose first terminal is held until the test settles it. */
function startDesktop(load: (session: Session) => Promise<Session>) {
  const events: string[] = []
  const page = desktopPage()
  const session = createTrackedSession(events)
  /** Settles with what notes that the terminal is disposed. */
  const terminal = Promise.withResolvers<() => void>()
  const signals: (AbortSignal | undefined)[] = []
  setFakeTerminalPreparer(async (mount, signal) => {
    signals.push(signal)
    return fakePrepared(mount, await terminal.promise)
  })
  const loadSpy = spySessionLoad(() => load(session))
  const target = desktopTarget()
  const host = createShellHost({ roots: page.roots, target })
  host.attach(page.slots, target.defaults)
  const starting = host.start()
  return {
    events,
    page,
    session,
    terminal,
    signals,
    host,
    starting,
    async cleanup() {
      terminal.resolve(() => {})
      await host.shutdown()
      loadSpy.mockRestore()
      setFakeTerminalPreparer()
    },
  }
}

test('Desktop shows its bar and the system messages before any terminal file is there', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDesktop((session) => Promise.resolve(session))
    const { host, page, session, terminal } = ctx
    try {
      await Bun.sleep(0)
      const bar = (page.roots.main as unknown as FakeElement).findFirst(
        (el) => el.className === 'wos-top-bar',
      )
      expect(bar).not.toBeNull()
      expect(host.visibleLines()).toEqual([''])
      expect(ctx.events).toEqual([])
      terminal.resolve(() => {})
      await ctx.starting
      expect(ctx.events).toEqual(['open'])
      expect(session.desktop?.firstWindowTitle).toBe('Terminal 1')
      await session.output!.write(new TextEncoder().encode('\x1b[1mWelcome\x1b[0m\r\n'))
      expect(host.visibleLines()).toEqual(['Welcome', ''])
      session.onOutputError!(new Error('A page error'))
      expect(host.visibleLines()).toContain('A page error')
    } finally {
      await ctx.cleanup()
    }
    // Console mode may use the same session next.
    expect(session.desktop).toBeUndefined()
  })
})

test('a Desktop without its terminal files fails before the session starts', async () => {
  await withUnhandledGuard(async () => {
    const pending = Promise.withResolvers<Session>()
    const ctx = startDesktop(() => pending.promise)
    try {
      ctx.terminal.reject(new Error('Ghostty init failed'))
      await Bun.sleep(0)
      expect(ctx.page.status.textContent).toContain('The terminal could not open.')
      pending.resolve(ctx.session)
      await expect(ctx.starting).rejects.toThrow('Ghostty init failed')
      expect(ctx.session.onChange).toBeUndefined()
      expect(ctx.events).toEqual([])
      expect(ctx.host.signal.aborted).toBe(true)
      expect(ctx.page.roots.terminal.children).toHaveLength(0)
      // What is still on its way for the terminal goes with the failure's last check.
      expect(ctx.signals.map((signal) => signal?.aborted)).toEqual([false])
      ctx.host.takeFailedStart()!.stop()
      expect(ctx.signals.map((signal) => signal?.aborted)).toEqual([true])
    } finally {
      pending.resolve(ctx.session)
      await ctx.cleanup()
    }
  })
})

test('a Desktop closed while its terminal is made leaves nothing behind', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDesktop((session) => Promise.resolve(session))
    let disposed = 0
    try {
      await Bun.sleep(0)
      const closing = ctx.host.shutdown()
      ctx.terminal.resolve(() => disposed++)
      await Promise.all([closing, ctx.starting])
      expect(disposed).toBe(1)
      expect(ctx.events).toEqual([])
      expect(ctx.page.roots.terminal.children).toHaveLength(0)
      const main = ctx.page.roots.main as unknown as FakeElement
      expect(main.findFirst((el) => el.className.includes('wos-terminal-mount'))).toBeNull()
    } finally {
      await ctx.cleanup()
    }
  })
})

test('a Desktop whose system does not start keeps no terminal out of sight', async () => {
  await withUnhandledGuard(async () => {
    const ctx = startDesktop((session) => Promise.resolve(session))
    let disposed = 0
    const main = ctx.page.roots.main as unknown as FakeElement
    const mount = () => main.findFirst((el) => el.className.includes('wos-terminal-mount'))
    try {
      ctx.terminal.resolve(() => disposed++)
      await ctx.starting
      expect(mount()).not.toBeNull()
      expect(disposed).toBe(0)
      ctx.session.onChange!({ phase: Phase.Failed, message: 'The network is down.' })
      expect(mount()).toBeNull()
      expect(disposed).toBe(1)
    } finally {
      await ctx.cleanup()
    }
    expect(disposed).toBe(1)
  })
})
