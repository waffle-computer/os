import { CardLook, DEFAULT_CARD_LOOK, type CardLookValue } from '../../wm'
import { StoredChoice } from './stored-choice'

export const CARD_LOOK_STORAGE_KEY = 'waffle-os.card-look'

/** The look of a phone's window picker, as it was last chosen. */
export function storedCardLook(storage: () => Storage): StoredChoice<CardLookValue> {
  const looks = Object.values(CardLook)
  return new StoredChoice(CARD_LOOK_STORAGE_KEY, looks, DEFAULT_CARD_LOOK, storage)
}
