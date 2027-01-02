import { expect, type Locator, type Page } from '@playwright/test'
import { LayoutMode, type LayoutModeValue } from '../../src/wm'

const SYSTEM_MENU = 'Waffle OS menu'
const layoutNames = {
  [LayoutMode.Floating]: 'Floating',
  [LayoutMode.Scrolling]: 'Scrolling',
  [LayoutMode.Tiling]: 'Tiling',
}

export const topBar = (page: Page) => page.locator('.desktop-top')
export const taskbar = (page: Page) =>
  page.getByRole('navigation', { name: 'Taskbar', exact: true })
export const task = (page: Page, name: string) =>
  taskbar(page).getByRole('button', { name, exact: true })
export const desktopNotice = (page: Page) => page.locator('.desktop-notice')
export const closeButton = (frame: Locator) =>
  frame.getByRole('button', { name: 'Close window', exact: true })
export const systemButton = (page: Page) =>
  page.getByRole('button', { name: SYSTEM_MENU, exact: true })
const systemMenu = (page: Page) => page.getByRole('menu', { name: SYSTEM_MENU, exact: true })
export const systemItem = (page: Page, name: string) =>
  systemMenu(page).getByRole('menuitem', { name, exact: true })

export async function openSystemMenu(page: Page) {
  await systemButton(page).click()
  const menu = systemMenu(page)
  await expect(menu).toBeVisible()
  return menu
}

export async function openLayoutChoice(page: Page, layout: LayoutModeValue) {
  await task(page, 'Command bar').click()
  const dialog = page.getByRole('dialog', { name: 'Commands' })
  await dialog.getByRole('combobox', { name: 'Search commands' }).fill('layout')
  const option = dialog.getByRole('option', { name: layoutNames[layout], exact: true })
  return { dialog, option }
}

/** Pick the layout through the command bar and wait for the frame that applied it. */
export async function chooseLayout(page: Page, layout: LayoutModeValue) {
  const { dialog, option } = await openLayoutChoice(page, layout)
  await option.click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('.wos-wm')).toHaveAttribute('data-wm-mode', layout)
}
