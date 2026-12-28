import { FilesModel, type FilesState } from '../src/desktop/files/model'

// Fail one reactive read in the mounted preview. Keep the real model and its watch intact.
function observePreview() {
  const subscribe = FilesModel.prototype.subscribe
  const listeners = new Set<(state: FilesState) => void>()
  let current: () => FilesModel
  let peak = 0
  FilesModel.prototype.subscribe = function (listener) {
    current = () => this
    const release = subscribe.call(this, listener)
    listeners.add(listener)
    peak = Math.max(peak, listeners.size)
    return () => {
      listeners.delete(listener)
      release()
    }
  }

  function fail() {
    const state = current().state
    const preview = state.preview
    if (!preview) throw new Error('Open a preview first')
    let failed = false
    const fault = {
      entry: preview.entry,
      get text() {
        if (failed) return preview.text
        failed = true
        throw new Error('Test preview rendering failure')
      },
    }
    for (const listener of listeners) listener({ ...state, preview: fault })
  }

  return {
    fail,
    refresh: () => current().reload(),
    subscriptions: () => ({ active: listeners.size, peak }),
    restore() {
      FilesModel.prototype.subscribe = subscribe
    },
  }
}

const recovery = observePreview()
export type RecoveryPage = typeof window & { recovery: typeof recovery }
Object.assign(window, { recovery })
