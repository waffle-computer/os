/** The download of one file failed. It says which file, so nothing has to read an error's text. */
export class AssetLoadError extends Error {
  constructor(
    readonly url: string,
    cause: unknown,
  ) {
    super(`Could not load ${url}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    })
    this.name = 'AssetLoadError'
  }
}

/** Compiles a Wasm file while it downloads. */
export async function loadWasm(file: string): Promise<WebAssembly.Module> {
  const { href } = new URL(file, location.href)
  try {
    const response = await fetch(href)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await WebAssembly.compileStreaming(response)
  } catch (cause) {
    throw new AssetLoadError(href, cause)
  }
}
