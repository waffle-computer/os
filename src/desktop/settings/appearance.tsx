import { Button } from '@kobalte/core/button'
import { Check, Plus } from '@lucide/solid'
import { createMemo, createSignal, For, getOwner, isDisposed, Show } from 'solid-js'
import { ranges, themes, type Theme, type Wallpaper } from '../preferences'
import { ariaState, Heading, Range, type SettingsView } from './controls'
import './previews.css'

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

function Upload(props: { add: (file: File) => void }) {
  let input: HTMLInputElement | undefined
  function pick(field: HTMLInputElement) {
    const file = field.files?.[0]
    field.value = ''
    if (file) props.add(file)
  }

  return (
    <>
      <Button class='settings-upload' aria-label='Add wallpaper' onClick={() => input?.click()}>
        <Plus size={21} aria-hidden='true' />
        <span>Add</span>
      </Button>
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
    const featured = themes.slice(0, 4)
    if (!featured.includes(props.prefs.theme)) featured[3] = props.prefs.theme
    return featured
  })
  const owner = getOwner()
  let revision = 0

  async function choose(apply: () => Promise<void>) {
    const request = ++revision
    setError('')
    try {
      await apply()
    } catch (reason) {
      if (revision !== request || (owner && isDisposed(owner))) return
      setError(reason instanceof Error ? reason.message : 'Could not apply this image.')
    }
  }

  function photo(wall: Wallpaper) {
    const selected = () => wall.key === props.prefs.wall.key
    return (
      <Button
        title={wall.name}
        aria-label={wall.name}
        aria-pressed={ariaState(selected())}
        onClick={() => void choose(() => props.model.chooseWallpaper(wall))}
      >
        <img alt='' src={wall.thumbnail} loading='lazy' />
        <Show when={selected()}>
          <Tick />
        </Show>
      </Button>
    )
  }

  return (
    <>
      <header>
        <h3>Theme</h3>
        <Button
          class='all-themes'
          aria-expanded={ariaState(expanded())}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded() ? 'Show fewer' : 'All ' + themes.length + ' themes'}
        </Button>
      </header>
      <div class='settings-themes'>
        <For each={visible()}>
          {(theme) => (
            <Button
              aria-pressed={ariaState(theme.key === props.prefs.theme.key)}
              onClick={() => void choose(() => props.model.chooseTheme(theme))}
            >
              <ThemePreview theme={theme} selected={theme.key === props.prefs.theme.key} />
              {theme.name}
            </Button>
          )}
        </For>
      </div>
      <Heading title='Wallpaper' detail={props.prefs.wall.name} />
      <div class='settings-photos'>
        <For each={props.prefs.theme.wallpapers}>{photo}</For>
        <Show when={props.prefs.custom} keyed>
          {photo}
        </Show>
        <Upload add={(file) => void choose(() => props.model.addWallpaper(file))} />
      </div>
      <Show when={error()}>
        <p role='alert'>{error()}</p>
      </Show>
      <Heading title='Windows' />
      <div class='settings-options'>
        <Range
          label='Opacity'
          bounds={ranges.opacity}
          value={props.prefs.opacity}
          unit='%'
          change={(opacity) => props.model.update({ opacity })}
        />
        <Range
          label='Background blur'
          bounds={ranges.blur}
          value={props.prefs.blur}
          change={(blur) => props.model.update({ blur })}
        />
      </div>
    </>
  )
}
