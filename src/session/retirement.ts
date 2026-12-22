import { RuntimeAvailabilityState, type RuntimeAvailability } from '@waffle-os/runtime'
import type { Attempt, PageClaim } from './attempt'
import { Phase, Remedy, type State } from './state'
import { describe, sentences, WAITING_FOR_CLOSE } from './storage'

const UNAVAILABLE = 'Close this tab and open Waffle OS in a new tab.'
const RELEASED = 'The previous session ended.'

/** A stop can report several independent errors, including failed final writes. */
export function diagnostic(error: unknown, seen = new Set<unknown>()): string {
  if (seen.has(error)) return ''
  seen.add(error)
  const message = describe(error)
  if (!(error instanceof Error)) return message
  const parts = error instanceof AggregateError ? error.errors.slice() : []
  if (error.cause !== undefined) parts.push(error.cause)
  const details = parts
    .map((part) => diagnostic(part, seen))
    .filter((text) => !message.includes(text))
  return details.length ? sentences(message, ...details) : message
}

/** The query and fragment of a URL, which can carry a signed token. */
const URL_SECRETS = /([a-z][a-z\d+.-]*:\/\/[^\s?#]*)[?#]\S*/gi

/** An error and its causes for the browser's console. */
export function loggable(error: unknown): string {
  return diagnostic(error).replace(URL_SECRETS, '$1')
}

interface Observation {
  readonly attempt: Attempt
  readonly read: () => RuntimeAvailability
  readonly signal: AbortSignal
  readonly publish: (state: State) => void
  readonly detail?: string
  readonly saveError?: string
}

/** A wake only refreshes the failed state. Only a new request can act on Retry. */
export async function observeRetirement(owner: PageClaim, observation: Observation): Promise<void> {
  const { attempt, read, signal, publish, saveError } = observation
  let { detail } = observation
  while (!signal.aborted) {
    const snapshot = owner
    const held = snapshot.state === RuntimeAvailabilityState.Held
    if (!held) {
      const error = diagnostic(snapshot.error)
      if (!detail?.includes(error)) detail = sentences(detail, error)
    }
    publish({
      phase: Phase.Failed,
      remedy: Remedy.Unavailable,
      message: held ? WAITING_FOR_CLOSE : UNAVAILABLE,
      detail,
      saveError,
    })
    const wake = held ? snapshot.changed(signal) : attempt.released(snapshot, signal)
    try {
      await wake
    } catch {
      return
    }
    if (signal.aborted) return
    const current = read()
    if (current.state === RuntimeAvailabilityState.Free) {
      publish({ phase: Phase.Failed, remedy: Remedy.Retry, message: RELEASED, detail, saveError })
      return
    }
    owner = current
  }
}
