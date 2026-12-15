export const DEMO_MANIFEST_SCHEMA = 'waffle-os-preview-demos/1'
export const DEMO_MANIFEST_URL = '/demos/manifest.json'
export const DEMO_URL_PREFIX = '/demos/'
export const DEMO_WASM_EXTENSION = '.wasm'
export const DEMO_MANIFEST_MAX_BYTES = 1 * 1024 * 1024
export const DEMO_MAX_BYTES = 64 * 1024 * 1024
export const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const
export const DEMO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/
export const DEMO_FILE_PATTERN = /^[A-Za-z0-9._-]+\.wasm$/
export const DEMO_SHA256_PATTERN = /^[0-9a-f]{64}$/

export interface PreviewDemoEntry {
  readonly name: string
  readonly file: string
  readonly bytes: number
  readonly sha256: string
}

export interface PreviewDemoManifest {
  readonly schema: typeof DEMO_MANIFEST_SCHEMA
  readonly commands: readonly PreviewDemoEntry[]
}

export function isValidDemoName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && DEMO_NAME_PATTERN.test(name)
}

export function hasWasmMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < WASM_MAGIC.length) return false
  return WASM_MAGIC.every((expected, index) => bytes[index] === expected)
}
