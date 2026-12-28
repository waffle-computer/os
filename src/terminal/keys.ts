import {
  keyLetter,
  terminalKeyCode,
  type Terminal,
  type TerminalInputEvent,
  type TerminalKeyInput,
} from 'ghostty-webgpu'
import { APPLE } from './platform'

export type { TerminalInputEvent }

const COMPOSING_KEY_CODE = 229
const COMPOSING_KEYS = /^(Dead|Process)$/
const ALT_GRAPH = 'AltGraph'
const PASTE_LETTER = 'V'
const KEYPAD_BEGIN = 'NumpadBegin'

type BrowserKey = Pick<
  KeyboardEvent,
  'key' | 'code' | 'keyCode' | 'isComposing' | 'getModifierState'
>

/** Safari ends composition before the key that confirmed it. */
export const isComposing = (event: BrowserKey) =>
  event.isComposing || event.keyCode === COMPOSING_KEY_CODE || COMPOSING_KEYS.test(event.key)

export const isPasteKey = (event: BrowserKey) => keyLetter(event) === PASTE_LETTER

export const keyText = (key: string) => (/^.$/su.test(key) ? key : '')

/** AltGr can type a character or accompany an editing key. Only the character arrives as input. */
export const isAltGraphText = (event: BrowserKey) =>
  event.getModifierState(ALT_GRAPH) && keyText(event.key) !== ''

export const isKeypadBegin = (code: string) => code === KEYPAD_BEGIN

const Type = { Key: 'key', Text: 'text' } as const
const Decision = { Claim: 'claim', Pass: 'pass' } as const
const Action = { Press: 'press', Repeat: 'repeat', Release: 'release' } as const
const UNKNOWN = 'unknown'
const LETTER = /^[a-z]$/i
const NON_STROKE = /^(Alt|Control|Shift|Meta|CapsLock|NumLock|AltGraph|Unidentified)$/

/** Command with these scrolls to the prompt before or after, as in Ghostty on a Mac. */
const PROMPT_JUMPS: Readonly<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1 }

function promptJump(input: TerminalInputEvent): number | undefined {
  if (!APPLE || input.type !== Type.Key || 'input' in input) return
  const key = input.event
  if (key.type !== 'keydown' || !key.metaKey || key.ctrlKey || key.altKey) return
  return PROMPT_JUMPS[key.code]
}

/** A press of the key `code`, with no modifier but Ctrl. */
export function stroke(code: string, control = false, text = ''): TerminalKeyInput {
  return {
    code,
    action: Action.Press,
    composing: false,
    text,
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
  if (key.type !== 'keydown' || isComposing(key) || isAltGraphText(key)) return
  const code = terminalKeyCode(key)
  if (!code || (NON_STROKE.test(key.key) && !isKeypadBegin(code))) return
  // Let the browser and Ghostty handle native paste shortcuts.
  if ((key.metaKey || key.ctrlKey) && isPasteKey(key)) return
  if (key.shiftKey && key.code === 'Insert') return
  return {
    code,
    composing: false,
    action: key.repeat ? Action.Repeat : Action.Press,
    text: keyText(key.key),
    modifiers: {
      shift: key.shiftKey ? UNKNOWN : undefined,
      alt: key.altKey ? UNKNOWN : undefined,
      super: key.metaKey ? UNKNOWN : undefined,
      capsLock: key.getModifierState('CapsLock'),
      numLock: key.getModifierState('NumLock'),
    },
  }
}

export function connectKeys(
  terminal: Terminal,
  changed: (armed: boolean) => void,
  enabled = () => true,
) {
  let armed = false
  function set(value: boolean) {
    armed = value
    changed(value)
  }
  /** Consume the same latch whether the stroke will be encoded now or after a reset. */
  function takeControl(input: TerminalInputEvent): TerminalKeyInput | undefined {
    if (!armed) return
    const key = eligible(input)
    if (!key) return
    // key() re-enters this input owner before dispatching to the line editor.
    set(false)
    return {
      ...key,
      modifiers: { ...key.modifiers, control: key.modifiers?.control ?? UNKNOWN },
    }
  }
  const connection = terminal.connectInput((input) => {
    if (!enabled()) return Decision.Claim
    const jump = promptJump(input)
    if (jump) {
      terminal.scrollByPrompt(jump)
      return Decision.Claim
    }
    const key = takeControl(input)
    if (!key) return Decision.Pass
    terminal.key(key)
    return Decision.Claim
  })
  return {
    takeControl,
    get controlArmed() {
      return armed
    },
    reset() {
      if (armed) set(false)
    },
    toggleControl() {
      if (enabled()) set(!armed)
    },
    press(code: string, control?: boolean, text?: string) {
      if (enabled()) return terminal.key(stroke(code, control, text))
    },
    dispose() {
      connection.dispose()
      if (armed) set(false)
    },
  }
}
