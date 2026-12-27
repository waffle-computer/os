import { createSignal, For, Show } from 'solid-js'
import { FileText, Folder, GitBranch } from '@lucide/solid'
import { App, type ClientProps } from '../src/desktop/contracts'
import { layoutTitles } from '../src/desktop/actions'
import waffle from '../src/desktop/waffle.png'

const project = [
  'docs',
  'src',
  'tests',
  'tools',
  'README.md',
  'index.html',
  'package.json',
  'tsconfig.json',
  'bun.lock',
  'vite.config.ts',
]
const colors = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'magenta', 'bright_foreground']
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

function Prompt() {
  return (
    <span class='prompt'>
      <b>waffle-os</b>
      <span>
        <GitBranch size={14} />
        main
      </span>
      <strong>❯</strong>
    </span>
  )
}
function Greeting(props: ClientProps) {
  return (
    <div class='greeting'>
      <img src={waffle} alt='Waffle' class='waffle-mark' />
      <div class='system-info'>
        <div class='terminal-user'>
          <strong>user</strong>@<b>waffle</b>
        </div>
        <div>
          <b>OS</b>Waffle OS
        </div>
        <div>
          <b>Shell</b>bash
        </div>
        <div>
          <b>Layout</b>
          {props.phone ? 'Single' : layoutTitles[props.layout]}
        </div>
        <div>
          <b>Theme</b>
          {props.preferences.theme.name}
        </div>
        <span class='terminal-colors'>
          <For each={colors}>
            {(name) => <span style={{ background: 'var(--' + name + ')' }} />}
          </For>
        </span>
      </div>
    </div>
  )
}
function Listing() {
  return (
    <div class='listing'>
      <For each={project}>
        {(name) => (
          <span>
            <Show when={name.includes('.')} fallback={<Folder size={14} />}>
              <FileText size={14} />
            </Show>
            {name}
          </span>
        )}
      </For>
    </div>
  )
}
const Demo = {
  Information: 'fastfetch',
  List: 'ls',
  Clear: 'clear',
  Quit: 'exit',
  Commands: 'commands',
  Lock: 'lock',
} as const
/** Local examples exercise window and keyboard behavior without starting any process. */
export function Terminal(props: ClientProps) {
  const [lines, setLines] = createSignal<string[]>([Demo.Information, Demo.List])
  const history: string[] = []
  let position = 0
  let input!: HTMLInputElement
  let screen!: HTMLDivElement
  const text = new Map([
    ['pwd', '/home/user/Projects/waffle-os'],
    ['whoami', 'user'],
    ['help', 'fastfetch  ls  pwd  whoami  clear  files  settings  editor  commands  lock  exit'],
  ])
  const lookup = (line: string) =>
    text.get(line) ??
    (line.startsWith('echo ')
      ? line.slice(5)
      : 'Preview terminal. Type help to see available examples.')
  function execute(line: string) {
    if (line === Demo.Clear) {
      setLines([])
      return
    }
    if (line === Demo.Quit) {
      props.close()
      return
    }
    if (line === Demo.Lock) {
      props.lock()
      return
    }
    if (line === Demo.Commands) {
      props.commands()
      return
    }
    const app = Object.values(App).find((a) => a.toLowerCase() === line)
    if (app) {
      props.open(app)
      return
    }
    setLines((old) => old.concat(line))
    requestAnimationFrame(() => {
      screen.scrollTop = screen.scrollHeight
    })
  }
  function command(e: KeyboardEvent) {
    if (e.isComposing) return
    const back = e.key === 'ArrowUp' || (e.ctrlKey && e.code === 'KeyP')
    const next = e.key === 'ArrowDown' || (e.ctrlKey && e.code === 'KeyN')
    if (back || next) {
      e.preventDefault()
      position = Math.min(history.length, Math.max(0, position + (back ? -1 : 1)))
      input.value = history[position] ?? ''
      return
    }
    if (e.ctrlKey && e.code === 'KeyL') {
      e.preventDefault()
      execute(Demo.Clear)
      return
    }
    if (e.key !== 'Enter') return
    e.preventDefault()
    const line = input.value.trim()
    input.value = ''
    if (!line) return
    history.push(line)
    position = history.length
    execute(line)
  }
  return (
    <div
      class='fixture-terminal'
      ref={(el) => {
        screen = el
      }}
      onClick={() => {
        if (!window.getSelection()?.toString()) input.focus()
      }}
    >
      <For each={lines()}>
        {(line) => (
          <div class='terminal-record'>
            <span>
              <Prompt />
              {line}
            </span>
            {line === Demo.Information ? <Greeting {...props} /> : null}
            {line === Demo.List ? <Listing /> : null}
            {line !== Demo.Information && line !== Demo.List ? <div>{lookup(line)}</div> : null}
          </div>
        )}
      </For>
      <div class='input-line'>
        <Prompt />
        <input
          data-terminal-input=''
          aria-label='Terminal input'
          ref={(el) => {
            input = el
          }}
          onKeyDown={command}
          autocomplete='off'
          spellcheck={false}
          autocapitalize='off'
        />
      </div>
    </div>
  )
}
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
