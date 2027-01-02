import ImagePlus from '@lucide/solid/icons/image-plus'
import { TipButton } from './tip'

export function Upload(props: { add: (file: File) => void; replace: boolean }) {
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
