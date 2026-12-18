import { setTimeout as sleep } from 'node:timers/promises'
import type { JSHandle, Page } from '@playwright/test'
import type { Runtime } from '@waffle-os/runtime'
import { current, screen, type Fixture } from './workspace'

/** A reset or a close takes seconds; one still running after this is stuck. */
const SETTLE_CAP_MS = 30_000
/** How long a stuck page has to describe itself before it counts as unresponsive. */
const REPORT_CAP_MS = 5_000
/** Lines of the console the failure shows. */
const SCREEN_TAIL_LINES = 3
/** The id that ends a per-Worker lock name, such as an I/O Worker's exit lock. */
const LOCK_ID = /-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const Outcome = { Settled: 'settled', Stalled: 'stalled' } as const

/** Where the runtime the session held when the operation began stands now. */
const Hold = {
  /** The session still offers it: the guest is stopping, or a reset is removing home. */
  Held: 'held',
  /** The session let it go and its disposal has not finished. */
  LettingGo: 'letting go',
  /** Disposed: presence is being left, or the next boot runs. */
  Disposed: 'disposed',
  /** The session held no runtime. */
  None: 'none',
} as const

/**
 * Run `operation` on the page's session and fail, naming where the session waits, when it has not
 * settled within the cap. The report gives the session's state (a reset still letting the old
 * system go is `resetting`; its reboot is `booting`, and `wait` names what the boot waits for),
 * where the runtime held at the start stands (`Hold`), the Web Locks the page holds and waits for
 * (the workspace's storage lock and its leader lock among them) and the end of the console. A page
 * whose main thread never yields cannot answer, and the failure says so.
 */
export async function settle(
  page: Page,
  name: string,
  operation: (session: Fixture) => Promise<void>,
): Promise<void> {
  const session = await current(page)
  const held = await session.evaluateHandle((s) => s.runtime)
  const settled = session.evaluate(operation).then(() => Outcome.Settled)
  const outcome = await capped(settled, SETTLE_CAP_MS, Outcome.Stalled)
  if (outcome === Outcome.Settled) return
  const report = await capped(describe(page, session, held), REPORT_CAP_MS, undefined)
  const where = report ?? `The page did not answer within ${REPORT_CAP_MS} ms.`
  throw new Error(`${name} did not settle within ${SETTLE_CAP_MS} ms. ${where}`)
}

/** `work`'s result, or `fallback` once `ms` passed first. */
async function capped<T, F>(work: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  const timer = new AbortController()
  try {
    return await Promise.race([work, sleep(ms, fallback, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}

async function describe(
  page: Page,
  session: JSHandle<Fixture>,
  held: JSHandle<Runtime | undefined>,
): Promise<string> {
  const facts = await session.evaluate(
    async (s, { runtime, holds }) => {
      const { phase, wait, message, bootId, closing } = s.state
      const where = () => {
        if (!runtime) return holds.None
        if (s.runtime === runtime) return holds.Held
        return runtime.disposed ? holds.Disposed : holds.LettingGo
      }
      const { held: owned = [], pending = [] } = await navigator.locks.query()
      const names = (locks: readonly LockInfo[]) =>
        locks.map(({ name = '', mode = '' }) => ({ name, mode }))
      return {
        state: { phase, wait, message, bootId, closing },
        runtime: where(),
        held: names(owned),
        pending: names(pending),
      }
    },
    { runtime: held, holds: Hold },
  )
  const tail = (await screen(page)).split('\n').slice(-SCREEN_TAIL_LINES)
  const locks = { held: tally(facts.held), pending: tally(facts.pending) }
  return JSON.stringify({ state: facts.state, runtime: facts.runtime, locks, console: tail })
}

/** Locks by name, without per-Worker ids, and mode, each with how many locks share it. */
function tally(locks: readonly { name: string; mode: string }[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { name, mode } of locks) {
    const kind = `${name.replace(LOCK_ID, '-*')} (${mode})`
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  return counts
}
