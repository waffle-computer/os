import { imageAttempt, type ImageStore } from './images'
import type { Theme, Wallpaper } from '../themes'
import { CUSTOM, edit, sameSelection, type Selection, type StoragePort } from './state'

export interface StoredImage {
  readonly id: string
  readonly blob: Blob
}

async function discard(images: ImageStore, id: string) {
  try {
    await images.remove(id)
  } catch {
    // The record no longer refers to these bytes. Never roll back a published choice.
  }
}

interface Choice {
  readonly theme: Theme
  readonly wall: Wallpaper
  readonly blob?: Blob
  readonly guard?: { current(): boolean; written(): void }
}

export async function publishChoice(
  storage: StoragePort | null,
  images: ImageStore,
  signal: AbortSignal,
  expected: Selection,
  { theme, wall, blob, guard }: Choice,
): Promise<StoredImage | undefined> {
  signal.throwIfAborted()
  const candidate = blob && { id: crypto.randomUUID(), blob }
  const write = candidate && images.write(candidate.blob, candidate.id)
  try {
    if (write) await imageAttempt(signal, () => write)
    let conflict = false
    const previous = await edit(
      storage,
      signal,
      (latest) => {
        if (guard && !guard.current()) return
        conflict = !sameSelection(latest, expected)
        if (conflict) return
        // Returning to the same wallpaper is still a newer choice than a pending upload.
        return {
          theme: theme.key,
          wall: wall.key,
          image: candidate?.id ?? latest.image,
          choice: crypto.randomUUID(),
        }
      },
      guard,
    )
    if (conflict) throw new Error('Could not save the wallpaper. Another tab changed it.')
    if (!previous && wall.key === CUSTOM) throw new Error('Could not save the wallpaper selection')
    if (!candidate || !previous) return
    if (previous.image) void discard(images, previous.image)
    return candidate
  } catch (error) {
    // Cache.put cannot be canceled. Only delete this candidate after the write finishes.
    if (write && candidate) {
      const remove = () => discard(images, candidate.id)
      void write.then(remove, remove)
    }
    throw error
  }
}
