import { onTestFinished } from 'bun:test'

const originals = new Map<string, PropertyDescriptor | undefined>()

function restore() {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  originals.clear()
}

// Waffle selects the browser host even for a document property set to undefined.
// A test may replace its page more than once, so save each original only once.
export function installPageGlobals(values: Readonly<Record<string, unknown>>) {
  if (!originals.size) onTestFinished(restore)
  for (const [key, value] of Object.entries(values)) {
    if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
}
