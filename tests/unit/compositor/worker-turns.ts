import { surfaceKey } from '../../../src/compositor/surface-turns'
import {
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'

type CommitMessage = Extract<WorkerOutMessage, { readonly commitId: number }>

function isCommit(message: WorkerOutMessage): message is CommitMessage {
  return 'commitId' in message
}

function updatesOf(message: CommitMessage): readonly SurfaceCommitPayload[] {
  return message.type === WorkerOutType.SurfaceCommit ? [message.payload] : message.updates
}

const keyOf = (update: SurfaceCommitPayload) =>
  surfaceKey(update.connectionGen, update.surfaceId, update.surfaceIncarnation)

/** The surfaces that the message brings a commit of. */
export function drawnSurfaces(message: CommitMessage): readonly string[] {
  return updatesOf(message).map(keyOf)
}

/** The subsurfaces that those commits place. */
function listedSurfaces(message: CommitMessage): readonly string[] {
  return updatesOf(message).flatMap(({ connectionGen, subsurfacesBelow, subsurfacesAbove }) =>
    subsurfacesBelow
      .concat(subsurfacesAbove)
      .map((child) => surfaceKey(connectionGen, child.surfaceId, child.incarnation)),
  )
}

/** Whether the worker holds the message back until the host is done with the earlier commit. */
function waitsFor(message: WorkerOutMessage, earlier: CommitMessage): boolean {
  if (isCommit(message)) {
    const drawn = drawnSurfaces(earlier)
    return drawnSurfaces(message).some((key) => drawn.includes(key))
  }
  if (message.type !== WorkerOutType.SurfaceRetired) return false
  const key = surfaceKey(message.connectionGen, message.surfaceId, message.surfaceIncarnation)
  return drawnSurfaces(earlier).concat(listedSurfaces(earlier)).includes(key)
}

/**
 * Hands a test's messages to the host when the worker would: one commit of a surface at a time, and
 * the end of a surface after all that name it. It joins none, so that the host gets each.
 */
export class WorkerTurns {
  readonly #send: (message: WorkerOutMessage) => void
  #sent: CommitMessage[] = []
  #waiting: WorkerOutMessage[] = []

  constructor(send: (message: WorkerOutMessage) => void) {
    this.#send = send
  }

  deliver(message: WorkerOutMessage): void {
    if (message.type === WorkerOutType.ClientDisconnected) this.#waiting = []
    this.#waiting.push(message)
    this.#sendFree()
  }

  done(commitId: number): void {
    this.#sent = this.#sent.filter((message) => message.commitId !== commitId)
    this.#sendFree()
  }

  #sendFree(): void {
    const later = this.#waiting
    this.#waiting = []
    for (const message of later) {
      const earlier = this.#sent.concat(this.#waiting.filter(isCommit))
      if (earlier.some((commit) => waitsFor(message, commit))) {
        this.#waiting.push(message)
        continue
      }
      if (isCommit(message)) this.#sent.push(message)
      this.#send(message)
    }
  }
}
