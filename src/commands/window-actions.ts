import { Kind, type FocusInput, type ListInput, type PlaceInput } from './contract'
import type { Command } from './declaration'

export const List: Command<ListInput> = {
  id: 'list',
  title: 'List windows and apps',
  kind: Kind.Look,
  grammar: async () => (await import('./window-input')).list,
}

export const Focus: Command<FocusInput> = {
  id: 'window focus',
  title: 'Focus window',
  kind: Kind.Change,
  grammar: async () => (await import('./window-input')).focus,
}

export const Place: Command<PlaceInput> = {
  id: 'window place',
  title: 'Place window',
  kind: Kind.Change,
  grammar: async () => (await import('./window-input')).place,
}
