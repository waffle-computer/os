/** The host can restore focus after mounting a previously open preview. */
export function focusFiles(root: HTMLElement) {
  const preview = root.querySelector<HTMLElement>('.wf-preview')
  const target = preview && !preview.closest('[inert]') ? preview : root
  target.focus({ preventScroll: true })
}
