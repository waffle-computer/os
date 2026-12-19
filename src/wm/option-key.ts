/** The `key` of a press that types nothing yet, such as an accent that waits for its letter. */
export const NO_CHARACTER_KEY = 'Dead'
/** Every printable ASCII character but Space, which all layouts type without Option. */
const ASCII_CHARACTER = /^[!-~]$/

type OptionPress = Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'key'>

/** Whether a press with this `KeyboardEvent.key` typed one character. Other keys have names. */
export function isCharacter(key: string): boolean {
  return Array.from(key).length === 1
}

/**
 * Whether Option makes this press type a character on a Mac, or start one. Outside a text field
 * that has to be an ASCII character: some layouts have no other way to type `]`, `{`, `|` or `^`,
 * so the press is the page's even where a binding has that key. All other characters that Option
 * types are Alt with that key.
 */
export function typesWithOption(
  { altKey, ctrlKey, metaKey, key }: OptionPress,
  isInTextField: boolean,
): boolean {
  if (!altKey || ctrlKey || metaKey) return false
  if (key === NO_CHARACTER_KEY || ASCII_CHARACTER.test(key)) return true
  return isInTextField && isCharacter(key)
}
