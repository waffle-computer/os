import '@fontsource-variable/jetbrains-mono'
import './bootloader.css'
import firmware from 'virtual:waffle-firmware'
import { peekShellMode, rememberShellMode, SHELL_QUERY_PARAM } from '../ui/shell/mode'
import type { BootMenuHandle, BootMenuOptions } from './contract'
import { mountBootMenu } from './menu'
import { navigatePostResetBoot } from './reset'

export { navigatePostResetBoot, peekShellMode, rememberShellMode, SHELL_QUERY_PARAM }
export type BootloaderMountOptions = Omit<BootMenuOptions, 'firmware'>

/** Lazy entry point for the interactive firmware menu. */
export function mountBootloader(options: BootloaderMountOptions): BootMenuHandle {
  return mountBootMenu({ ...options, firmware })
}
