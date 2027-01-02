import { Button } from '@kobalte/core/button'
import ArrowLeft from '@lucide/solid/icons/arrow-left'
import Blend from '@lucide/solid/icons/blend'
import ChevronRight from '@lucide/solid/icons/chevron-right'
import Droplets from '@lucide/solid/icons/droplets'
import { createEffect, createMemo, createSignal, For, getOwner, isDisposed, Show } from 'solid-js'
import type { Dispatch } from '../../commands/contract'
import { ranges, themes, type Theme, type Wallpaper } from '../preferences'
import { chooseTheme } from '../preferences/theme-command'
import { ariaState, Heading, Range, type SettingsView } from './controls'
import { ThemePreview } from './theme-preview'
import { Tick } from './tick'
import { TipButton } from './tip'
import { Upload } from './upload'
import './previews.css'

const featuredCount = 4
const escapeKey = 'Escape'

export function Appearance(props: SettingsView & { dispatch: Dispatch }) {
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
    const applied = await choose(() => chooseTheme(props.dispatch, theme))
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
