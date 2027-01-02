import type {
  ShellHost,
  ShellOptions,
  ShellParts,
  ShellSlots,
  TerminalAppearance,
} from '../../src/ui'

/** Standalone so the driver can pass it to the bundled page as its options. */
export function appearanceOptions() {
  const large: TerminalAppearance = {
    font: { family: 'monospace', size: 26 },
    palette: {
      background: '#203040',
      ansi: Array.from({ length: 16 }, (_, index) => (index === 1 ? '#ff7700' : '#e0e1e2')),
    },
  }
  const initial = {
    terminalAppearance: { font: { size: 20 }, palette: { background: '#123456' } },
  } satisfies Pick<ShellOptions<ShellParts>, 'terminalAppearance'>

  function rejectInvalidFamily(
    host: Pick<ShellHost<ShellParts>, 'setTerminalAppearance'>,
    toolbar: HTMLElement,
  ) {
    try {
      host.setTerminalAppearance({
        font: { family: '/ 2 monospace' },
        palette: { background: '#ffaabb' },
      })
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      toolbar.setAttribute('aria-label', 'Rejected invalid family')
    }
  }

  function present<P extends ShellParts>(
    host: ShellHost<P>,
    slots: ShellSlots,
    parts: P,
    signal: AbortSignal,
  ) {
    const doc = slots.status.ownerDocument
    const toolbar = doc.createElement('aside')
    Object.assign(toolbar.style, { position: 'fixed', bottom: '0', right: '0', zIndex: '1000' })
    const button = (label: string, run: () => void) => {
      const node = doc.createElement('button')
      node.textContent = label
      node.addEventListener('click', run, { signal })
      toolbar.append(node)
    }
    let view = host.attach(slots, parts)
    button('Invalid family', () => rejectInvalidFamily(host, toolbar))
    button('Large text', () => host.setTerminalAppearance(large))
    button('Stock text', () => host.setTerminalAppearance())
    button('Remount large', () => {
      view.dispose()
      host.setTerminalAppearance(large)
      view = host.attach(slots, parts)
    })
    button('End appearance example', () => void host.shutdown())
    doc.body.append(toolbar)
    signal.addEventListener('abort', () => toolbar.remove(), { once: true })
  }
  return { ...initial, present }
}
