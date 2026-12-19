import type { WaylandConnection } from './connection'
import { joinCommits } from './join-commits'
import type { SurfaceCommitEvent } from './ports'
import { surfaceKey } from './surface-turns'

/** The commits that go to the page together, by surface. */
interface QueuedUpdate {
  readonly conn: WaylandConnection
  readonly commits: Map<string, SurfaceCommitEvent>
  /** Run in order once the page is done with the update, or while it is hidden. */
  readonly followers: (() => void)[]
}

interface NextUpdate extends QueuedUpdate {
  /** Passes it to the page. Missing until the pixels are read. */
  pass?: () => void
}

export interface CommitQueuePort {
  /**
   * Reads the pixels, for `CommitQueue.isRead`. `CommitQueue.done` must follow once the page has
   * shown them, or if it never gets them.
   */
  read(conn: WaylandConnection, update: number, commits: readonly SurfaceCommitEvent[]): void
  /** Lets go of what a commit holds that never goes to the page. */
  drop(conn: WaylandConnection, commit: SurfaceCommitEvent): void
}

type CommittedSurface = Pick<
  SurfaceCommitEvent,
  'connectionGen' | 'surfaceId' | 'surfaceIncarnation'
>

export function commitKey(commit: CommittedSurface): string {
  return surfaceKey(commit.connectionGen, commit.surfaceId, commit.surfaceIncarnation)
}

function names(update: QueuedUpdate, key: string): boolean {
  if (update.commits.has(key)) return true
  return Array.from(update.commits.values()).some(
    ({ connectionGen, subsurfacesBelow, subsurfacesAbove }) =>
      subsurfacesBelow
        .concat(subsurfacesAbove)
        .some((child) => surfaceKey(connectionGen, child.surfaceId, child.incarnation) === key),
  )
}

function sharesSurface(a: QueuedUpdate, b: QueuedUpdate): boolean {
  return Array.from(a.commits.keys()).some((key) => b.commits.has(key))
}

function isBehind(update: QueuedUpdate, ahead: ReadonlyMap<number, QueuedUpdate>): boolean {
  return Array.from(ahead.values()).some((other) => sharesSurface(update, other))
}

function runFollowers({ followers }: QueuedUpdate): void {
  for (const follow of followers.splice(0)) follow()
}

/**
 * Keeps at most two frames of each surface: one with the page, and the next one, which is read
 * meanwhile so that large frames lose no time.
 *
 * The page may fall behind for long: a hidden tab gets no animation frames. Later commits of the
 * surface wait here unread and join into one.
 */
export class CommitQueue {
  readonly #port: CommitQueuePort
  /** No two updates in the same stage share a surface, so each waits only for the stage ahead. */
  readonly #onPage = new Map<number, QueuedUpdate>()
  readonly #next = new Map<number, NextUpdate>()
  readonly #waiting = new Set<QueuedUpdate>()
  /** Surfaces that are gone, but that an update still names. */
  readonly #retiring = new Map<string, () => void>()
  #isPageHidden = false
  #nextUpdate = 1

  constructor(port: CommitQueuePort) {
    this.#port = port
  }

  push(conn: WaylandConnection, commits: readonly SurfaceCommitEvent[]): void {
    const named = commits.map((commit) => [commitKey(commit), commit] as const)
    const update: QueuedUpdate = { conn, commits: new Map(named), followers: [] }
    for (const earlier of this.#waiting) this.#take(update, earlier)
    this.#waiting.add(update)
    this.#advance()
  }

  /**
   * Calls `pass` once the page is done with the last frame of the update's surfaces, or the client
   * is gone.
   */
  isRead(id: number, pass: () => void): void {
    const update = this.#next.get(id)
    if (!update) return
    update.pass = pass
    this.#advance()
  }

  /** The page has shown the update, or never will. */
  done(id: number): void {
    const update = this.#onPage.get(id) ?? this.#next.get(id)
    if (!update) return
    this.#onPage.delete(id)
    this.#next.delete(id)
    runFollowers(update)
    this.#advance()
    this.#finishRetiring()
  }

  /**
   * Runs `follow` once the page is done with what the surface has here by now. What a client asks of
   * the page so comes after the commits that it made before, whether they show or get lost.
   */
  after(key: string, follow: () => void): void {
    const last = this.#updates().findLast(({ commits }) => commits.has(key))
    if (!last || this.#isPageHidden) follow()
    else last.followers.push(follow)
  }

  /** Without animation frames, the page may be done with an update only once it shows again. */
  setPageHidden(isHidden: boolean): void {
    this.#isPageHidden = isHidden
    if (!isHidden) return
    for (const update of this.#updates()) runFollowers(update)
  }

  /** Drops what the surface has waiting, and runs `finish` once no update names the surface. */
  retire(key: string, finish: () => void): void {
    for (const update of this.#waiting) this.#dropCommit(update, key)
    this.#retiring.set(key, finish)
    this.#advance()
    this.#finishRetiring()
  }

  /** The client is gone, and the page drops what it has of it. */
  disconnect(connectionGen: number): void {
    const isGone = ({ conn }: QueuedUpdate) => conn.connectionGen === connectionGen
    for (const update of this.#waiting) if (isGone(update)) this.#waiting.delete(update)
    for (const [id, update] of this.#next) {
      if (!isGone(update)) continue
      this.#next.delete(id)
      update.pass?.()
    }
    for (const [id, update] of this.#onPage) if (isGone(update)) this.#onPage.delete(id)
    this.#finishRetiring()
  }

  /** Joins an earlier update into a newer one, if any surface is in both. */
  #take(update: QueuedUpdate, earlier: QueuedUpdate): void {
    if (!sharesSurface(update, earlier)) return
    this.#waiting.delete(earlier)
    for (const [key, older] of earlier.commits) {
      const newer = update.commits.get(key)
      update.commits.set(key, newer ? joinCommits(older, newer) : older)
    }
    update.followers.push(...earlier.followers)
  }

  /** All that is here. Of the updates with the same surface, the one that comes first is first. */
  #updates(): QueuedUpdate[] {
    const onPage: QueuedUpdate[] = Array.from(this.#onPage.values())
    return onPage.concat(Array.from(this.#next.values()), Array.from(this.#waiting))
  }

  #advance(): void {
    for (const [id, update] of this.#next) {
      if (!update.pass || isBehind(update, this.#onPage)) continue
      this.#next.delete(id)
      this.#onPage.set(id, update)
      update.pass()
    }
    for (const update of this.#waiting) {
      if (isBehind(update, this.#next)) continue
      this.#waiting.delete(update)
      const id = this.#nextUpdate++
      this.#next.set(id, update)
      this.#port.read(update.conn, id, Array.from(update.commits.values()))
    }
  }

  #dropCommit(update: QueuedUpdate, key: string): void {
    const commit = update.commits.get(key)
    if (!commit) return
    update.commits.delete(key)
    this.#port.drop(update.conn, commit)
    if (update.commits.size > 0) return
    this.#waiting.delete(update)
    runFollowers(update)
  }

  #finishRetiring(): void {
    if (this.#retiring.size === 0) return
    const updates = this.#updates()
    for (const [key, finish] of this.#retiring) {
      if (updates.some((update) => names(update, key))) continue
      this.#retiring.delete(key)
      finish()
    }
  }
}
