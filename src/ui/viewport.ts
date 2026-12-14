const NORMAL_SCALE = 1.01

export function fitViewport(onFit?: () => void) {
  const viewport = window.visualViewport
  if (!viewport) {
    if (onFit) window.addEventListener('resize', onFit)
    return
  }
  const { style } = document.querySelector('main')!
  const fit = () => {
    if (viewport.scale > NORMAL_SCALE) return
    const covered = viewport.height < document.documentElement.clientHeight
    style.maxHeight = covered ? `${viewport.height}px` : ''
    style.top = covered ? `${viewport.offsetTop}px` : ''
    onFit?.()
  }
  viewport.addEventListener('resize', fit)
  viewport.addEventListener('scroll', fit)
  window.addEventListener('resize', fit)
  fit()
}
