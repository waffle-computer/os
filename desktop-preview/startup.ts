async function start() {
  const screen = document.getElementById('startup')!
  // Keep the desktop stylesheet out of the document's render-blocking resources.
  const { preview } = await import('./main')
  screen.querySelector('[role="status"]')!.textContent = 'Preparing sample files…'
  await preview()
  screen.remove()
}

void start().catch((error: unknown) => {
  document.getElementById('startup-error')!.hidden = false
  console.error(error)
})
