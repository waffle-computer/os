/** A refused navigation can throw immediately or silently leave the document in place. */
export const ANSWER_TIMEOUT_MS = 15_000

export async function reloadPage(
  reload = () => location.reload(),
  timeoutMs = ANSWER_TIMEOUT_MS,
): Promise<never> {
  reload()
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error('The page did not reload. Reload it yourself.')), timeoutMs)
  })
}
