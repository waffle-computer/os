import { createSignal, Show, onSettled } from 'solid-js'
import ArrowRight from '@lucide/solid/icons/arrow-right'
import LockKeyhole from '@lucide/solid/icons/lock-keyhole'
import { now, today } from './clock'
import type { Desktop } from './shell'
import { WaffleMark } from './mark'

const hourCycle = 12
export function Lock(props: { desktop: Desktop }) {
  const [unlock, setUnlock] = createSignal(false)
  const date = now()
  const hours = () =>
    props.desktop.services.prefs.clock24
      ? date().getHours()
      : date().getHours() % hourCycle || hourCycle
  const digits = (value: number) => String(value).padStart(2, '0')
  let area!: HTMLDivElement
  const advance = () => {
    if (unlock()) {
      props.desktop.dismiss()
      return
    }
    setUnlock(true)
    area.focus({ preventScroll: true })
  }
  function press(e: KeyboardEvent) {
    if (e.key === 'Tab' || e.isComposing) return
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
      // Option+Shift+Space types a nonbreaking space but can still click a focused button.
      if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') e.preventDefault()
      return
    }
    if (e.target instanceof HTMLButtonElement && e.key !== 'Escape') return
    e.preventDefault()
    if (e.key === 'Escape') {
      area.focus()
      setUnlock(false)
      return
    }
    if (!unlock() || e.key === 'Enter' || e.key === ' ') advance()
  }
  onSettled(() => {
    area.focus({ preventScroll: true })
  })
  return (
    <div
      class='lock-screen'
      ref={(el) => {
        area = el
      }}
      onKeyDown={press}
      tabindex={-1}
      role='dialog'
      aria-label='Locked'
      aria-modal='true'
    >
      <Show
        when={unlock()}
        fallback={
          <button class='lock-clock' onClick={advance}>
            <span>
              <WaffleMark size={24} />
              {today(date(), true)}
            </span>
            <span class='lock-digits'>
              <span>{digits(hours())}</span>
              {digits(date().getMinutes())}
            </span>
            <span>
              <LockKeyhole size={17} />
              {props.desktop.spaces.phone() ? 'Tap to unlock' : 'Press any key to unlock'}
            </span>
          </button>
        }
      >
        <div class='unlock'>
          <button class='lock-back' onClick={() => setUnlock(false)}>
            Back
          </button>
          <div class='unlock-box'>
            <WaffleMark size={60} />
            <h2>Waffle OS</h2>
            <button onClick={() => props.desktop.dismiss()}>
              Unlock <ArrowRight size={16} />
            </button>
            <small>Screen lock only. Files remain accessible.</small>
          </div>
        </div>
      </Show>
    </div>
  )
}
