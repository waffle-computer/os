import { createEffect, For, onCleanup } from 'solid-js'
import FileText from '@lucide/solid/icons/file-text'
import { layoutTitles } from '../src/desktop/actions'
import type { ClientProps } from '../src/desktop/contracts'
import { TerminalStyles, type TerminalAppearance } from '../src/terminal/appearance'
import { mountTerminal } from './terminal'
import { loadMark } from './terminal-output'

export function previewTerminals() {
  const styles = new TerminalStyles()
  const mark = loadMark()

  function Terminal(props: ClientProps) {
    let mount!: HTMLDivElement
    let client: ReturnType<typeof mountTerminal> | undefined
    createEffect(
      () => ({
        theme: props.preferences.theme,
        layout: props.phone ? 'Single' : layoutTitles[props.layout],
      }),
      (info, previous) => {
        if (previous?.theme === info.theme && previous.layout === info.layout) return
        if (client) return client.update(info)
        client = mountTerminal(mount, styles, mark, props, info)
      },
      { schedule: true },
    )
    onCleanup(() => client?.dispose())
    return (
      <div
        class='fixture-terminal'
        data-terminal-input=''
        tabindex={-1}
        ref={(el) => {
          mount = el
        }}
      />
    )
  }
  return { Terminal, setTerminalAppearance: (next: TerminalAppearance) => styles.set(next) }
}

const mainFile = `import { mountDesktop } from '../src/desktop'
import { Settings } from '../src/desktop/preferences'

const root = document.getElementById('desktop')
const settings = new Settings()

export function start(services) {
  const desktop = mountDesktop(root, {
    ...services,
    settings,
  })

  return desktop
}`

export function Editor() {
  return (
    <div class='fixture-editor'>
      <div class='editor-tab'>
        <FileText size={15} />
        main.ts<span>Read only</span>
      </div>
      <pre>
        <For each={mainFile.split('\n')}>
          {(line, i) => (
            <div>
              <span>{i() + 1}</span>
              {line}
            </div>
          )}
        </For>
      </pre>
    </div>
  )
}
