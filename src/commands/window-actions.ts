import { Kind, type FocusInput, type ListInput, type PlaceInput } from './contract'
import type { Command } from './declaration'

export const List: Command<ListInput> = {
  id: 'list',
  title: 'List windows and apps',
  kind: Kind.Look,
  usage: '',
  parse: async (words) => (await import('./cli-inputs')).parseList(words),
}

export const Focus: Command<FocusInput> = {
  id: 'window focus',
  title: 'Focus window',
  kind: Kind.Change,
  usage: '[WINDOW]',
  parse: async (words) => (await import('./cli-inputs')).parseFocus(words),
}

export const Place: Command<PlaceInput> = {
  id: 'window place',
  title: 'Place window',
  kind: Kind.Change,
  usage: '[WINDOW] REGION | --at X,Y | --left-of, --right-of, --above, --below WINDOW',
  parse: async (words) => (await import('./cli-inputs')).parsePlace(words),
}
