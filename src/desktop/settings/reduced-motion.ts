import { createSignal, onSettled } from 'solid-js'
import { REDUCED_MOTION_QUERY } from '../../wm/contract'

export function reducedMotion() {
  const query = window.matchMedia(REDUCED_MOTION_QUERY)
  const [reduced, setReduced] = createSignal(query.matches)
  onSettled(() => {
    const update = () => setReduced(query.matches)
    query.addEventListener('change', update)
    update()
    return () => query.removeEventListener('change', update)
  })
  return reduced
}
