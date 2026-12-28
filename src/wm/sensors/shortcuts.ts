import type { KeymapEntry, Platform } from '@shaulavo/hotkeys'
import { ShortcutMap } from '../../shortcuts'
import { WM_CATALOGUE } from './catalogue'

export {
  ShortcutScopes,
  withShortcut,
  type HostedKeys,
  type KeyScope,
  type KeyScopeOptions,
} from '../../shortcuts'

const WM_KEYMAP: readonly KeymapEntry[] = WM_CATALOGUE.flatMap(({ id, keys }) =>
  keys === null ? [] : [{ keys, command: id }],
)

export class Keymap extends ShortcutMap {
  constructor(platform?: Platform) {
    super(WM_KEYMAP, platform)
  }
}
