import '@fontsource-variable/jetbrains-mono'
import './bootloader.css'
import firmware from 'virtual:waffle-firmware'
import type { BootMenuHandle, BootMenuOptions } from './contract'
import { mountBootMenu } from './menu'
import { navigatePostResetBoot } from './reset'

export { navigatePostResetBoot }
export type BootloaderMountOptions = Omit<BootMenuOptions, 'firmware'>

/** Lazy entry point for the interactive firmware menu. */
export function mountBootloader(options: BootloaderMountOptions): BootMenuHandle {
  return mountBootMenu({ ...options, firmware })
}
