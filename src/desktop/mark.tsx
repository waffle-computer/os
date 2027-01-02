import mark from '../waffle.svg?inline'

/** The enclosing control or heading supplies the accessible name. */
export function WaffleMark(props: { size: number }) {
  return (
    <img
      class='waffle-mark'
      src={mark}
      width={props.size}
      height={props.size}
      alt=''
      draggable='false'
    />
  )
}
