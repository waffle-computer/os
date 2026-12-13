import type { RuntimeFilesystem } from '@waffle-os/runtime'

// In 0.0.179 a failed commit after consent resumes the kernel silently. While
// retirement is in progress the kernel rejects drain. Only resume on a live reply.
const RECHECK_MS = 1_500
export function monitorHandoff(
  filesystem: RuntimeFilesystem,
  signal: AbortSignal,
  resume: () => void,
) {
  let timer: ReturnType<typeof setTimeout>
  const stop = () => clearTimeout(timer)
  const check = async () => {
    if (signal.aborted || filesystem.ownershipLost) return
    try {
      await filesystem.drain()
    } catch {
      if (!signal.aborted && !filesystem.ownershipLost) schedule()
      return
    }
    signal.removeEventListener('abort', stop)
    if (!signal.aborted && !filesystem.ownershipLost) resume()
  }
  function schedule() {
    timer = setTimeout(() => void check(), RECHECK_MS)
  }
  signal.addEventListener('abort', stop, { once: true })
  schedule()
}
