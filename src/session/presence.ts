import { PresenceRole, PresenceWait, type PresenceState } from '@waffle-os/runtime/workspaces'
import { Phase, Wait, type State } from './state'
import { WAITING_FOR_CLOSE } from './storage'

const FOLLOWING_MESSAGE = 'Waffle OS is running in another tab.'

const FOLLOWER_WAIT: Partial<Record<PresenceWait, Wait>> = {
  [PresenceWait.Leader]: Wait.Leader,
  [PresenceWait.OtherVersion]: Wait.OtherVersion,
}

const WAIT_MESSAGE: Partial<Record<Wait, string>> = {
  [Wait.Retirement]: WAITING_FOR_CLOSE,
  [Wait.Leader]: 'Waffle OS is starting in another tab.',
  [Wait.OtherVersion]:
    'Another tab runs a different version of Waffle OS. Close that tab to run Waffle OS here.',
  [Wait.SuspendedLeader]:
    'A suspended tab still holds Waffle OS storage. Waiting for it to come back or close.',
  [Wait.OldPage]:
    "This site's data was cleared while another tab was running Waffle OS. Close that tab to start here.",
}

/** The waits of a page that has not found its leader yet, or is about to lead itself. */
const BOOTING_WAIT: Partial<Record<PresenceWait, Wait>> = {
  [PresenceWait.Retirement]: Wait.Retirement,
  [PresenceWait.SuspendedLeader]: Wait.SuspendedLeader,
  [PresenceWait.OldPage]: Wait.OldPage,
}

type PresenceFields = Pick<State, 'phase' | 'wait' | 'message'>

function following(state: PresenceState): PresenceFields {
  const wait = state.wait && FOLLOWER_WAIT[state.wait]
  if (!wait) return { phase: Phase.Following, message: FOLLOWING_MESSAGE }
  return { phase: Phase.Following, wait, message: WAIT_MESSAGE[wait] }
}

function booting(state: PresenceState): PresenceFields {
  const wait = state.wait && BOOTING_WAIT[state.wait]
  if (!wait) return { phase: Phase.Booting }
  return { phase: Phase.Booting, wait, message: WAIT_MESSAGE[wait] }
}

/**
 * What the session shows for a presence state it does not drive itself: following another tab,
 * looking for a leader, or waiting for a tab that still holds storage. Leading, parking and ending
 * are the session's own transitions.
 */
export function presenceFields(state: PresenceState): PresenceFields | undefined {
  if (state.role === PresenceRole.Follower) return following(state)
  if (state.role === PresenceRole.Joining || state.role === PresenceRole.Starting)
    return booting(state)
  return undefined
}
