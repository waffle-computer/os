import ALargeSmall from '@lucide/solid/icons/a-large-small'
import { createEffect, createMemo } from 'solid-js'
import { bindTerminalFont } from '../../terminal/appearance'
import { ranges } from '../preferences'
import { desktopFont } from '../themes/colors'
import { Range, type SettingsView } from './controls'

export function TerminalSettings(props: SettingsView) {
  let sample!: HTMLDivElement
  const font = createMemo(() => props.prefs.font)
  createEffect(font, (size) => bindTerminalFont(sample, desktopFont(size)))
  return (
    <>
      <header class='font-heading'>
        <h3>JetBrains Mono</h3>
        <span>{font()} px</span>
      </header>
      <div
        class='settings-terminal'
        role='group'
        aria-label='Terminal font preview'
        ref={(el) => {
          sample = el
        }}
        style={{ '--max-font': ranges.font.max + 'px' }}
      >
        <div>
          ABCDEFGHIJKLM
          <wbr />
          NOPQRSTUVWXYZ
        </div>
        <div>
          abcdefghijklm
          <wbr />
          nopqrstuvwxyz
        </div>
        <div>0123456789</div>
        <div class='similar-glyphs'>{'0Oo  1Il|  2Z  5S  8B'}</div>
        <div>{'()[]{} <> /\\ :; ,.'}</div>
      </div>
      <div class='settings-options'>
        <Range
          icon={ALargeSmall}
          label='Font size'
          bounds={ranges.font}
          value={font()}
          change={(font) => props.model.update({ font })}
        />
      </div>
    </>
  )
}
