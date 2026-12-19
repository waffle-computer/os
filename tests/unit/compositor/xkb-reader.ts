import type { ModifierMasks } from '../../../src/wm'

/**
 * Reads a keymap as `xkbKeymap` writes it, and says what a key gives in some state. It knows only
 * that much of XKB. The real libxkbcommon gives the same.
 */

const KEYCODE_OFFSET = 8
/** The bits of the modifiers that change characters, by the names that key types have for them. */
const MODIFIER_BITS: Readonly<Record<string, number>> = {
  none: 0,
  Shift: 1 << 0,
  Lock: 1 << 1,
  NumLock: 1 << 4,
  LevelThree: 1 << 7,
}

/** The characters of the keypad's symbols that are no digits. */
const KEYPAD_CHARACTERS: Readonly<Record<string, string>> = {
  KP_Decimal: '.',
  KP_Separator: ',',
  KP_Add: '+',
  KP_Subtract: '-',
  KP_Multiply: '*',
  KP_Divide: '/',
  KP_Equal: '=',
}

interface KeyType {
  readonly modifiers: number
  /** The index of the symbol for each mix of those modifiers. */
  readonly levels: ReadonlyMap<number, number>
  /** The modifiers that such a mix does not use up. */
  readonly kept: ReadonlyMap<number, number>
}

interface KeyGroup {
  readonly type: string
  readonly symbols: readonly string[]
}

function maskOf(names: string): number {
  return names.split('+').reduce((mask, name) => {
    const bit = MODIFIER_BITS[name]
    if (bit === undefined) throw new Error(`unknown modifier ${name}`)
    return mask | bit
  }, 0)
}

function readType(body: string): KeyType {
  const maps = Array.from(
    body.matchAll(/map\[([^\]]+)\] = Level(\d+)/g),
    ([, names, level]) => [maskOf(names!), Number(level) - 1] as const,
  )
  const preserves = Array.from(
    body.matchAll(/preserve\[([^\]]+)\] = ([^;]+);/g),
    ([, names, kept]) => [maskOf(names!), maskOf(kept!)] as const,
  )
  return {
    modifiers: maskOf(/modifiers = ([^;]+);/.exec(body)![1]!),
    levels: new Map(maps),
    kept: new Map(preserves),
  }
}

const splitSymbols = (list: string) => list.split(',').map((symbol) => symbol.trim())

function readGroups(body: string): readonly KeyGroup[] {
  const short = /^\s*\[([^\]]+)\]\s*$/.exec(body)
  if (short) {
    const symbols = splitSymbols(short[1]!)
    return [{ type: symbols.length > 1 ? 'TWO_LEVEL' : 'ONE_LEVEL', symbols }]
  }
  const groups = body.matchAll(/type(?:\[Group\d\])?="([^"]+)", symbols\[Group\d\]=\[([^\]]+)\]/g)
  return Array.from(groups, ([, type, list]) => ({ type: type!, symbols: splitSymbols(list!) }))
}

export class XkbReader {
  /** Every symbol that the keymap names. */
  readonly symbols: ReadonlySet<string>
  readonly #types: ReadonlyMap<string, KeyType>
  readonly #names: ReadonlyMap<number, string>
  readonly #keys: ReadonlyMap<string, readonly KeyGroup[]>

  constructor(keymap: string) {
    this.#types = new Map(
      Array.from(keymap.matchAll(/type "([^"]+)" \{([^}]+)\}/g), ([, name, body]) => [
        name!,
        readType(body!),
      ]),
    )
    this.#names = new Map(
      Array.from(keymap.matchAll(/^<(\w+)> = (\d+);$/gm), ([, name, code]) => [
        Number(code),
        name!,
      ]),
    )
    this.#keys = new Map(
      Array.from(keymap.matchAll(/^key <(\w+)> \{(.+)\};$/gm), ([, name, body]) => [
        name!,
        readGroups(body!),
      ]),
    )
    const onKeys = Array.from(this.#keys.values()).flat()
    const inActions = Array.from(keymap.matchAll(/^interpret (\w+)\+/gm), ([, symbol]) => symbol!)
    this.symbols = new Set(onKeys.flatMap(({ symbols }) => symbols).concat(inActions))
  }

  #groupOf(evdev: number, { group }: ModifierMasks): KeyGroup {
    const name = this.#names.get(evdev + KEYCODE_OFFSET)
    const groups = name === undefined ? undefined : this.#keys.get(name)
    if (!groups) throw new Error(`no key ${evdev}`)
    return groups[group % groups.length]!
  }

  /** The name of the symbol that a key has with these modifiers. */
  symbol(evdev: number, masks: ModifierMasks): string {
    const { depressed, locked } = masks
    const { type, symbols } = this.#groupOf(evdev, masks)
    const { modifiers, levels } = this.#types.get(type)!
    return symbols[levels.get((depressed | locked) & modifiers) ?? 0] ?? 'NoSymbol'
  }

  /** The modifiers that the key's type counts as used up. */
  used(evdev: number, masks: ModifierMasks): number {
    const { depressed, locked } = masks
    const { modifiers, kept } = this.#types.get(this.#groupOf(evdev, masks).type)!
    return modifiers & ~(kept.get((depressed | locked) & modifiers) ?? 0)
  }

  /**
   * The character that a press types, or `null` for none. With Caps Lock on, a key whose type does
   * not name that gives capitals.
   */
  character(evdev: number, masks: ModifierMasks): string | null {
    const symbol = this.symbol(evdev, masks)
    const keypad = KEYPAD_CHARACTERS[symbol] ?? /^KP_(\d)$/.exec(symbol)?.[1]
    if (keypad !== undefined) return keypad
    const unicode = /^U([0-9A-F]{4,6})$/.exec(symbol)
    if (!unicode) return null
    const character = String.fromCodePoint(Number.parseInt(unicode[1]!, 16))
    const { modifiers } = this.#types.get(this.#groupOf(evdev, masks).type)!
    const isCapital = (masks.locked & ~modifiers & MODIFIER_BITS.Lock!) !== 0
    return isCapital ? character.toUpperCase() : character
  }
}
