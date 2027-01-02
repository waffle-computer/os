import { Region } from '../wm/core'
import { Kind, type FocusInput, type ListInput, type PlaceInput } from './contract'
import type { Command } from './declaration'

const WINDOW =
  'Use a window ID from waffle list or a unique app name. Omit WINDOW to use the calling terminal.'

export const List: Command<ListInput> = {
  id: 'list',
  title: 'List windows and apps',
  kind: Kind.Look,
  usage: '',
  details: () => 'Run waffle list --json for IDs, focus, desktops, outputs and rectangles.',
  async parse(words) {
    if (!words.length) return { ok: true, input: {} }
    return (await import('../session/desktop-options')).invalidArguments(
      'This command takes no arguments.',
    )
  },
}

export const Focus: Command<FocusInput> = {
  id: 'window focus',
  title: 'Focus window',
  kind: Kind.Change,
  usage: '[WINDOW]',
  details: () => WINDOW + ' Restore a hidden window with waffle window focus w4.',
  async parse(words) {
    if (!words.length) return { ok: true, input: {} }
    const { isName, invalidArguments } = await import('../session/desktop-options')
    if (words.length !== 1 || !isName(words[0])) return invalidArguments('Choose one window.')
    return { ok: true, input: { target: words[0] } }
  },
}

export const Place: Command<PlaceInput> = {
  id: 'window place',
  title: 'Place window',
  kind: Kind.Change,
  usage: '[WINDOW] REGION | --at X,Y | --left-of, --right-of, --above, --below WINDOW',
  details: () =>
    WINDOW +
    ' In Floating layout, use waffle window place Files left-half or waffle window place --at 80,60. ' +
    'Use Floating for exact rectangles and --at. In Tiling, try waffle window place w4 --left-of w2. Regions include ' +
    Object.values(Region).join(', ') +
    '.',
  parse: async (words) => (await import('./place-input')).parsePlace(words),
}
