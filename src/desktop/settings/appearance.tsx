import { Button } from '@kobalte/core/button'
import ArrowLeft from '@lucide/solid/icons/arrow-left'
import Blend from '@lucide/solid/icons/blend'
import ChevronRight from '@lucide/solid/icons/chevron-right'
import Droplets from '@lucide/solid/icons/droplets'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { ranges, themes, type PickerState, type Wallpaper } from '../preferences'
import { ariaState, Heading, Range, type SettingsView } from './controls'
import { ThemePreview } from './theme-preview'
import { ChoiceFeedback } from './choice-feedback'
import { TipButton } from './tip'
import { Upload } from './upload'
import './previews.css'

const featuredCount = 4
const escapeKey = 'Escape'

export function Appearance(props: SettingsView) {
  const [picker, setPicker] = createSignal<PickerState>()
  const pending = () => picker()?.pending
  const failure = () => picker()?.failure
  createEffect(
    () => props.model,
    (settings) => settings.followPicker(setPicker),
  )
  const [expanded, setExpanded] = createSignal(false)
  const visible = createMemo(() => {
    if (expanded()) return themes
    const featured = themes.slice(0, featuredCount)
    if (!featured.includes(props.prefs.theme)) featured[featuredCount - 1] = props.prefs.theme
    return featured
  })
  let gallery!: HTMLDivElement
  let all!: HTMLButtonElement

  createEffect(expanded, (open, previous) => {
    if (previous === undefined) return
    const target = open ? gallery.querySelector('button[aria-pressed=true]') : all
    if (!(target instanceof HTMLElement)) return
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: open ? 'center' : 'nearest' })
  })

  function back() {
    setExpanded(false)
  }

  function escape(event: KeyboardEvent) {
    if (!expanded() || event.isComposing || event.key !== escapeKey) return
    event.preventDefault()
    event.stopPropagation()
    back()
  }

  // Settings publishes the failure even if the panel closes before the request finishes.
  function choose(request: Promise<void>) {
    void request.catch(() => {})
  }

  function photo(wall: Wallpaper) {
    const selected = () => wall === props.prefs.wall
    const busy = () => pending() === wall
    const failed = () => failure()?.target === wall
    const loaded = () => picker()?.loaded(wall)
    function description() {
      if (busy()) return 'Loading'
      if (failed()) return 'Select again to retry'
      if (loaded()) return 'Loaded earlier this session'
    }
    return (
      <TipButton
        name={wall.name}
        description={description()}
        tip={description() ? `${wall.name} · ${description()}` : wall.name}
        busy={busy()}
        selected={selected()}
        action={() => choose(props.model.chooseWallpaper(wall))}
      >
        <img alt='' src={wall.thumbnail} loading='lazy' />
        <Show when={!busy() && !failed() && !selected() && loaded()}>
          <span class='wall-source' aria-hidden='true'>
            Loaded earlier
          </span>
        </Show>
        <ChoiceFeedback selected={selected()} busy={busy()} failed={failed()} />
      </TipButton>
    )
  }

  return (
    <div class='appearance' onKeyDown={escape}>
      <header class={['choice-heading', { 'gallery-heading': expanded() }]}>
        <Show
          when={expanded()}
          fallback={
            <Button
              ref={(el) => {
                all = el
              }}
              class='all-themes'
              onClick={() => setExpanded(true)}
            >
              All {themes.length} themes <ChevronRight size={15} aria-hidden='true' />
            </Button>
          }
        >
          <Button class='all-themes' onClick={back}>
            <ArrowLeft size={16} aria-hidden='true' /> Back
          </Button>
        </Show>
        <div class='choice-messages'>
          <h3 class={{ 'sr-only': Boolean(pending() ?? failure()) }}>
            {expanded() ? 'All themes' : 'Theme'}
          </h3>
          <div role='status' aria-atomic='true'>
            {pending() && `Loading ${pending()?.name}…`}
          </div>
          <Show when={failure()}>
            <div role='alert'>{failure()?.message}</div>
          </Show>
        </div>
      </header>
      <div
        class='settings-themes'
        ref={(el) => {
          gallery = el
        }}
      >
        <For each={visible()}>
          {(theme) => (
            <Button
              aria-pressed={ariaState(theme === props.prefs.theme)}
              aria-busy={ariaState(pending() === theme)}
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true })
                choose(props.model.chooseTheme(theme))
              }}
            >
              <ThemePreview
                theme={theme}
                selected={theme === props.prefs.theme}
                busy={pending() === theme}
                failed={failure()?.target === theme}
              />
              {theme.name}
            </Button>
          )}
        </For>
      </div>
      <Show when={!expanded()}>
        <header class='wall-heading'>
          <h3>Wallpaper</h3>
          <span>{props.prefs.wall.name}</span>
          <Upload
            add={(file) => choose(props.model.addWallpaper(file))}
            replace={Boolean(props.prefs.custom)}
          />
        </header>
        <div class='settings-photos'>
          <For each={props.prefs.theme.wallpapers}>{photo}</For>
          <Show when={props.prefs.custom} keyed>
            {photo}
          </Show>
        </div>
        <Heading title='Windows' />
        <div class='settings-options'>
          <Range
            icon={Blend}
            label='Opacity'
            bounds={ranges.opacity}
            value={props.prefs.opacity}
            unit='%'
            change={(opacity) => props.model.update({ opacity })}
          />
          <Range
            icon={Droplets}
            label='Background blur'
            bounds={ranges.blur}
            value={props.prefs.blur}
            change={(blur) => props.model.update({ blur })}
          />
        </div>
      </Show>
    </div>
  )
}
