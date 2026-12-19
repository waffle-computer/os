import type { Terminal, TerminalInputEvent, TerminalKeyInput } from 'ghostty-webgpu'
import { APPLE } from './platform'

export const COMPOSING_KEY_CODE = 229
const MISSING_KEY_CODE = 0
const PASTE_KEY_CODE = 86
const PASTE_POSITION = 'KeyV'

/** Match Ghostty's keyLetter: use the position only when the browser gives no code or is composing. */
export function isPasteKey({ keyCode, code }: Pick<KeyboardEvent, 'keyCode' | 'code'>): boolean {
  if (keyCode === MISSING_KEY_CODE || keyCode === COMPOSING_KEY_CODE) return code === PASTE_POSITION
  return keyCode === PASTE_KEY_CODE
}

const Type = { Key: 'key', Text: 'text' } as const
const Decision = { Claim: 'claim', Pass: 'pass' } as const
const Action = { Press: 'press', Repeat: 'repeat', Release: 'release' } as const
const UNKNOWN = 'unknown'
const LETTER = /^[a-z]$/i
const NON_STROKE = /^(Alt|Control|Shift|Meta|CapsLock|NumLock|AltGraph|Dead|Process|Unidentified)$/

/** Command with these scrolls to the prompt before or after, as in Ghostty on a Mac. */
const PROMPT_JUMPS: Readonly<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1 }

function promptJump(input: TerminalInputEvent): number | undefined {
  if (!APPLE || input.type !== Type.Key || 'input' in input) return
  const key = input.event
  if (key.type !== 'keydown' || !key.metaKey || key.ctrlKey || key.altKey) return
  return PROMPT_JUMPS[key.code]
}

/** A press of the key `code`, with no modifier but Ctrl. */
export function stroke(code: string, control = false): TerminalKeyInput {
  return {
    code,
    action: Action.Press,
    composing: false,
    text: '',
    modifiers: control ? { control: UNKNOWN } : {},
  }
}

function eligible(input: TerminalInputEvent): TerminalKeyInput | undefined {
  if (input.type === Type.Text && typeof input.data === 'string' && LETTER.test(input.data))
    return stroke('Key' + input.data.toUpperCase())
  if (input.type !== Type.Key) return
  if ('input' in input) {
    if (!input.input.composing && input.input.action !== Action.Release) return input.input
    return
  }
  const key = input.event
  if (key.type !== 'keydown' || key.isComposing || NON_STROKE.test(key.key)) return
  // Let the browser and Ghostty handle native paste shortcuts.
  if ((key.metaKey || key.ctrlKey) && isPasteKey(key)) return
  if (key.shiftKey && key.code === 'Insert') return
  const code = LETTER.test(key.key) ? 'Key' + key.key.toUpperCase() : key.code
  if (!code || key.getModifierState('AltGraph')) return
  return {
    code,
    composing: false,
    action: key.repeat ? Action.Repeat : Action.Press,
    text: key.key.length === 1 ? key.key : '',
    modifiers: {
      shift: key.shiftKey ? UNKNOWN : undefined,
      alt: key.altKey ? UNKNOWN : undefined,
      super: key.metaKey ? UNKNOWN : undefined,
      capsLock: key.getModifierState('CapsLock'),
      numLock: key.getModifierState('NumLock'),
    },
  }
}

export function connectKeys(terminal: Terminal, changed: (armed: boolean) => void) {
  let armed = false
  function set(value: boolean) {
    armed = value
    changed(value)
  }
  const connection = terminal.connectInput((input) => {
    const jump = promptJump(input)
    if (jump) {
      terminal.scrollByPrompt(jump)
      return Decision.Claim
    }
    if (!armed) return Decision.Pass
    const key = eligible(input)
    if (!key) return Decision.Pass
    // key() re-enters this input owner before dispatching to the line editor.
    set(false)
    terminal.key({
      ...key,
      modifiers: { ...key.modifiers, control: key.modifiers?.control ?? UNKNOWN },
    })
    return Decision.Claim
  })
  return {
    reset: () => set(false),
    toggleControl: () => set(!armed),
    press: (code: string, control?: boolean) => terminal.key(stroke(code, control)),
    dispose() {
      connection.dispose()
      if (armed) set(false)
    },
  }
}
