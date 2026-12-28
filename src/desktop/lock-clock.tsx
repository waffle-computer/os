import { now, today } from './clock'
import { WaffleMark } from './mark'

const HALF_DAY = 12
const digits = (value: number) => String(value).padStart(2, '0')

export function LockClock(props: { clock24: boolean }) {
  const date = now()
  const hours = () => (props.clock24 ? date().getHours() : date().getHours() % HALF_DAY || HALF_DAY)
  return (
    <>
      <span class='lock-date'>
        <WaffleMark size={24} />
        {today(date(), true)}
      </span>
      <span class='lock-digits'>
        <span>{digits(hours())}</span>
        {digits(date().getMinutes())}
      </span>
    </>
  )
}
