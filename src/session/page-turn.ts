// Stream writes and digest promises can both settle in microtasks. Reuse
// one channel per operation to give input and Worker replies a task turn.
export async function withPageTurns<T>(
  signal: AbortSignal,
  work: (next: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const channel = new MessageChannel()
  try {
    return await work(() => nextTurn(channel, signal))
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
}

async function nextTurn(channel: MessageChannel, signal: AbortSignal) {
  signal.throwIfAborted()
  const turn = Promise.withResolvers<void>()
  const resume = () => turn.resolve()
  channel.port1.onmessage = resume
  signal.addEventListener('abort', resume, { once: true })
  try {
    channel.port2.postMessage(null)
    await turn.promise
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', resume)
  }
}

export async function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const { promise, resolve } = Promise.withResolvers<void>()
  const wake = () => resolve()
  const timer = setTimeout(wake, ms)
  signal.addEventListener('abort', wake, { once: true })
  try {
    await promise
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', wake)
  }
  signal.throwIfAborted()
}
