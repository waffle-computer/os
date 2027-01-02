/** Retire the caller even when a file read or an imported module cannot be interrupted. */
export async function pending<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  const cancelled = Promise.withResolvers<undefined>()
  const cancel = () => cancelled.resolve(undefined)
  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([cancelled.promise, work])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
