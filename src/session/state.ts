import type { defaults } from './programs'
import type { storageInfo } from './storage'

export const Phase = {
  Booting: 'booting',
  Busy: 'busy',
  Ready: 'ready',
  Running: 'running',
  Resetting: 'resetting',
  Failed: 'failed',
  Closed: 'closed',
} as const
export type Phase = (typeof Phase)[keyof typeof Phase]

export interface State {
  readonly phase: Phase
  readonly running?: string
  readonly message?: string
  readonly backend?: string
  readonly storage?: Awaited<ReturnType<typeof storageInfo>>
  readonly saveError?: string
  readonly defaults?: typeof defaults
  readonly ownershipLost?: boolean
  readonly synced?: boolean
  readonly closing?: boolean
  readonly releasing?: boolean
  readonly resetFailed?: boolean
}

export const Consent = { Release: 'release', Decline: 'decline' } as const
export const TakeoverStatus = { Busy: 'busy' } as const
export const Refusal = {
  Unresponsive: 'unresponsive',
  FlushFailed: 'flush-failed',
  Declined: 'declined',
} as const
export const WORKSPACE_BUSY = 'WORKSPACE_BUSY'
export const BUSY_POLICY = 'error'

export const Stage = {
  Preflight: 'preflight',
  Storage: 'storage',
  Image: 'image',
  Upgrade: 'upgrade',
  Ready: 'ready',
} as const

export type BootEvent =
  | { stage: typeof Stage.Preflight; startedAt: number }
  | { stage: typeof Stage.Storage; storage: Awaited<ReturnType<typeof storageInfo>> }
  | { stage: typeof Stage.Image; installed: number; total: number; held: string[] }
  | { stage: typeof Stage.Upgrade; release: string; detail: string }
  | { stage: typeof Stage.Ready; message?: string }
