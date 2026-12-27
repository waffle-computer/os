import { CardLook, DEFAULT_CARD_LOOK, type CardLookValue } from '../../wm'
import { StoredChoice } from './stored-choice'

export const CARD_LOOK_STORAGE_KEY = 'waffle-os.card-look'

export const CARD_LOOK_LABELS: Readonly<Record<CardLookValue, string>> = {
  [CardLook.Stacked]: 'Stacked',
  [CardLook.SideBySide]: 'Side by side',
  [CardLook.Overlap]: 'Overlapping',
}

export const CARD_LOOKS_TITLE = 'Window picker'

/** The look of a phone's window picker, as it was last chosen. */
export function storedCardLook(storage: () => Storage): StoredChoice<CardLookValue> {
  const looks = Object.values(CardLook)
  return new StoredChoice(CARD_LOOK_STORAGE_KEY, looks, DEFAULT_CARD_LOOK, storage)
}
