import { CommandGroup, type Command } from './list'

export function programVerb(item: Command | undefined) {
  if (item?.group !== CommandGroup.Programs) return
  return item.selectPath ? 'Show' : 'Copy'
}
