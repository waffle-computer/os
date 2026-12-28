import { Button } from '@kobalte/core/button'
import ArrowLeft from '@lucide/solid/icons/arrow-left'
import Blend from '@lucide/solid/icons/blend'
import Check from '@lucide/solid/icons/check'
import ChevronRight from '@lucide/solid/icons/chevron-right'
import Droplets from '@lucide/solid/icons/droplets'
import ImagePlus from '@lucide/solid/icons/image-plus'
import { createEffect, createMemo, createSignal, For, getOwner, isDisposed, Show } from 'solid-js'
import { ranges, themes, type Theme, type Wallpaper } from '../preferences'
import { ariaState, Heading, Range, type SettingsView } from './controls'
import { TipButton } from './tip'
import './previews.css'

const featuredCount = 4
const escapeKey = 'Escape'

function Tick() {
  return (
    <span class='settings-tick' aria-hidden='true'>
      <Check size={13} strokeWidth={3} />
    </span>
  )
}

function ThemePreview(props: { theme: Theme; selected: boolean }) {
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
      <Show when={props.selected}>
        <Tick />
      </Show>
    </span>
  )
}

function Upload(props: { add: (file: File) => void; replace: boolean }) {
  const label = () => (props.replace ? 'Replace image' : 'Add wallpaper')
  let input!: HTMLInputElement
  function pick(field: HTMLInputElement) {
    const file = field.files?.[0]
    field.value = ''
    if (file) props.add(file)
  }

  return (
    <>
      <TipButton class='settings-upload' name={label()} action={() => input.click()}>
        <ImagePlus size={17} aria-hidden='true' />
        {props.replace ? 'Replace image' : 'Add'}
      </TipButton>
      <input
        hidden
        type='file'
        accept='image/png,image/webp,image/jpeg,image/avif'
        ref={(field) => {
          input = field
        }}
        onChange={(event) => pick(event.currentTarget)}
      />
    </>
  )
}

export function Appearance(props: SettingsView) {
  const [error, setError] = createSignal('')
  const [expanded, setExpanded] = createSignal(false)
  const visible = createMemo(() => {
    if (expanded()) return themes
    const featured = themes.slice(0, featuredCount)
    if (!featured.includes(props.prefs.theme)) featured[featuredCount - 1] = props.prefs.theme
    return featured
  })
  const owner = getOwner()
  let revision = 0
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

  async function choose(apply: () => Promise<void>) {
    const request = ++revision
    const current = () => revision === request && !(owner && isDisposed(owner))
    setError('')
    try {
      await apply()
      return current()
    } catch (reason) {
      if (current())
        setError(reason instanceof Error ? reason.message : 'Could not apply this image.')
      return false
    }
  }

  async function pick(theme: Theme) {
    const browsing = expanded()
    const applied = await choose(() => props.model.chooseTheme(theme))
    if (browsing && applied && props.model.snapshot().theme === theme) back()
  }

  function photo(wall: Wallpaper) {
    const selected = () => wall.key === props.prefs.wall.key
    return (
      <TipButton
        name={wall.name}
        selected={selected()}
        action={() => void choose(() => props.model.chooseWallpaper(wall))}
      >
        <img alt='' src={wall.thumbnail} loading='lazy' />
        <Show when={selected()}>
          <Tick />
        </Show>
      </TipButton>
    )
  }

  return (
    <div class='appearance' onKeyDown={escape}>
      <Show
        when={expanded()}
        fallback={
          <header>
            <h3>Theme</h3>
            <Button
              ref={(el) => {
                all = el
              }}
              class='all-themes'
              onClick={() => setExpanded(true)}
            >
              All {themes.length} themes <ChevronRight size={15} aria-hidden='true' />
            </Button>
          </header>
        }
      >
        <header class='gallery-heading'>
          <Button class='all-themes' onClick={back}>
            <ArrowLeft size={16} aria-hidden='true' /> Back
          </Button>
          <h3>All themes</h3>
        </header>
      </Show>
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
              onClick={() => void pick(theme)}
            >
              <ThemePreview theme={theme} selected={theme === props.prefs.theme} />
              {theme.name}
            </Button>
          )}
        </For>
      </div>
      <Show when={error()}>
        <p role='alert'>{error()}</p>
      </Show>
      <Show when={!expanded()}>
        <header class='wall-heading'>
          <h3>Wallpaper</h3>
          <span>{props.prefs.wall.name}</span>
          <Upload
            add={(file) => void choose(() => props.model.addWallpaper(file))}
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
