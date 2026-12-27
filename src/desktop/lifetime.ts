/** An initializer may synchronously retire the presentation before returning its disposer. */
export function onRelease(signal: AbortSignal, dispose: () => void) {
  if (signal.aborted) {
    dispose()
    signal.throwIfAborted()
  }
  signal.addEventListener('abort', dispose, { once: true })
}
