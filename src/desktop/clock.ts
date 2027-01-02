import { createSignal, onSettled } from 'solid-js'

const MINUTE_MS = 60_000

export function now() {
  const [date, setDate] = createSignal(new Date())
  let timer: number
  function schedule() {
    timer = window.setTimeout(
      () => {
        setDate(new Date())
        schedule()
      },
      MINUTE_MS - (Date.now() % MINUTE_MS),
    )
  }
  onSettled(() => {
    schedule()
    return () => window.clearTimeout(timer)
  })
  return date
}

export const today = (date: Date, long = false) =>
  date.toLocaleDateString('en-US', {
    weekday: long ? 'long' : 'short',
    month: long ? 'long' : 'short',
    day: 'numeric',
  })

export const formatTime = (date: Date, clock24: boolean) =>
  date.toLocaleTimeString('en-US', {
    hour: clock24 ? '2-digit' : 'numeric',
    minute: '2-digit',
    hourCycle: clock24 ? 'h23' : 'h12',
  })
