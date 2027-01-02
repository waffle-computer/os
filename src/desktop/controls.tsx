import { TopBar, Taskbar } from './bars'
import type { Desktop } from './shell'

export function Controls(props: { desktop: Desktop }) {
  const notice = () => props.desktop.message() || props.desktop.services.progress?.()
  return (
    <>
      <TopBar desktop={props.desktop} />
      <Taskbar desktop={props.desktop} />
      <div class='desktop-notice' aria-live='polite' hidden={!notice()}>
        {notice()}
      </div>
    </>
  )
}
