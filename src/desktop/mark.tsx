import mark from '../waffle.svg?inline'

/** The enclosing control or heading supplies the accessible name. */
export function WaffleMark({ size }: { size: number }) {
  return <img class='waffle-mark' src={mark} width={size} height={size} alt='' draggable={false} />
}
