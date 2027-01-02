import { createSignal } from 'solid-js'
import { MAIN_OUTPUT, Presentation, type CardLookValue } from '../wm'
import { Panel, type Windows } from './contracts'

/** Reflect the view's picker choice. Only the page host persists it. */
export function cardPicker(
  wm: Pick<Windows, 'engine' | 'views' | 'isOpen'>,
  signal: AbortSignal,
  changed?: (look: CardLookValue) => void,
) {
  const [current, update] = createSignal(wm.views.cardLook)
  function choose(look: CardLookValue) {
    if (signal.aborted || wm.isOpen(Panel.Lock)) return
    const output = wm.engine.frame.get().outputs.get(MAIN_OUTPUT)
    if (output?.presentation !== Presentation.Single || wm.views.cardLook === look) return
    wm.views.setCardLook(look)
    update(wm.views.cardLook)
    changed?.(look)
  }
  return { current, choose }
}

export type CardPicker = ReturnType<typeof cardPicker>
