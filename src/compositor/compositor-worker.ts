import { CompositorWorkerSession } from './worker-session'
import type { WorkerInMessage, WorkerOutMessage } from './worker-protocol'

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerInMessage>) => void) | null
  postMessage(message: WorkerOutMessage, transfer?: Transferable[]): void
}

const session = new CompositorWorkerSession((message, transfer) => {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(message, transfer)
    return
  }
  workerScope.postMessage(message)
})

workerScope.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  session.handleMessage(event.data)
}
