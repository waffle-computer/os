import { PresenceRole, PresenceWait, type PresenceState } from '@waffle-os/runtime/workspaces'
import { Phase, Wait, type State } from './state'

export const LEADER_CLOSED_MESSAGE =
  'The tab running Waffle OS closed; restarted here from its saved disk.'

const FOLLOWING_MESSAGE = 'Waffle OS is running in another tab.'

const FOLLOWER_WAIT: Partial<Record<PresenceWait, Wait>> = {
  [PresenceWait.Leader]: Wait.Leader,
  [PresenceWait.OtherVersion]: Wait.OtherVersion,
}

const WAIT_MESSAGE: Partial<Record<Wait, string>> = {
  [Wait.Leader]: 'Waffle OS is starting in another tab.',
  [Wait.OtherVersion]:
    'Another tab runs a different version of Waffle OS. Close that tab to run Waffle OS here.',
  [Wait.SuspendedLeader]:
    'A suspended tab still holds Waffle OS storage. Waiting for it to come back or close.',
}

type PresenceFields = Pick<State, 'phase' | 'wait' | 'message'>

function following(state: PresenceState): PresenceFields {
  const wait = state.wait && FOLLOWER_WAIT[state.wait]
  if (!wait) return { phase: Phase.Following, message: FOLLOWING_MESSAGE }
  return { phase: Phase.Following, wait, message: WAIT_MESSAGE[wait] }
}

/**
 * What the session shows for a presence state it does not drive itself: following another tab,
 * looking for a leader, or waiting on storage a suspended tab holds. Leading, parking and ending
 * are the session's own transitions.
 */
export function presenceFields(state: PresenceState): PresenceFields | undefined {
  if (state.role === PresenceRole.Follower) return following(state)
  if (state.role === PresenceRole.Starting && state.wait === PresenceWait.SuspendedLeader) {
    const wait = Wait.SuspendedLeader
    return { phase: Phase.Booting, wait, message: WAIT_MESSAGE[wait] }
  }
  if (state.role === PresenceRole.Joining || state.role === PresenceRole.Starting)
    return { phase: Phase.Booting }
  return undefined
}
