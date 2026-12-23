const WASM_TYPE = 'application/wasm'

class DownloadError extends Error {
  constructor(
    readonly url: string,
    cause: unknown,
  ) {
    super(`Could not load ${url}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    })
  }
}

/**
 * Files that belong together could not all be used. The message is that of the first failure. Each
 * entry of `failedDownloads` settles with one file's URL if that file did not arrive.
 */
export class AssetLoadError extends Error {
  constructor(
    cause: unknown,
    readonly failedDownloads: readonly Promise<string | undefined>[],
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'AssetLoadError'
  }
}

/** The browser compiles during the download only with the right MIME type. */
async function compile(response: Response): Promise<WebAssembly.Module> {
  const type = response.headers.get('Content-Type')?.toLowerCase()
  if (type === WASM_TYPE && typeof WebAssembly.compileStreaming === 'function')
    return WebAssembly.compileStreaming(response)
  return WebAssembly.compile(await response.arrayBuffer())
}

/** `fetch`, or whatever the page puts in its place. */
export type FetchFile = (url: string, init: { signal?: AbortSignal }) => Promise<Response>

async function loadWasm(
  file: string,
  request: FetchFile,
  signal?: AbortSignal,
): Promise<WebAssembly.Module> {
  const { href } = new URL(file, location.href)
  try {
    const response = await request(href, { signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await compile(response)
  } catch (cause) {
    // Either the file arrived and its contents are the problem, or nobody needs it any more.
    if (cause instanceof WebAssembly.CompileError || signal?.aborted) throw cause
    throw new DownloadError(href, cause)
  }
}

function failedDownload(load: Promise<unknown>): Promise<string | undefined> {
  return load.then(
    () => undefined,
    (error: unknown) => (error instanceof DownloadError ? error.url : undefined),
  )
}

/** One failure rejects at once. `signal` then also ends the downloads that are still running. */
export async function loadWasmFiles(
  files: readonly string[],
  signal?: AbortSignal,
  request: FetchFile = fetch,
): Promise<readonly WebAssembly.Module[]> {
  const loads = files.map((file) => loadWasm(file, request, signal))
  try {
    return await Promise.all(loads)
  } catch (cause) {
    throw new AssetLoadError(cause, loads.map(failedDownload))
  }
}
