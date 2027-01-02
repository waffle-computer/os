import type { Theme } from '../preferences'
import { ChoiceFeedback } from './choice-feedback'

export function ThemePreview(props: {
  theme: Theme
  selected: boolean
  busy: boolean
  failed: boolean
}) {
  const colors = () => props.theme.colors
  return (
    <span class='settings-preview' aria-hidden='true'>
      <img alt='' src={props.theme.wallpapers[0].thumbnail} />
      <span
        class='settings-sample'
        style={{ '--sample': colors().background, color: colors().bright_foreground }}
      >
        <span />
        <span />
        <span />
        <span class='settings-swatches'>
          <span style={{ background: colors().red }} />
          <span style={{ background: colors().yellow }} />
          <span style={{ background: colors().green }} />
          <span style={{ background: colors().blue }} />
          <span style={{ background: colors().magenta }} />
        </span>
      </span>
      <ChoiceFeedback selected={props.selected} busy={props.busy} failed={props.failed} />
    </span>
  )
}
