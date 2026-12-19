import { lstatSync, readFileSync } from 'node:fs'
import { BUILD_ID_PATTERN, BUILD_META } from './preview-contract.ts'

export const INDEX = 'index.html'
export const ASSETS = 'assets/'
export const INVENTORY = 'preview.json'
export const MAX_METADATA_BYTES = 1024 * 1024
const STAMP = new RegExp(`<meta name="${BUILD_META}" content="([^"]+)">`)
const EXISTING_META = new RegExp(`<meta\\b[^>]*\\bname\\s*=\\s*["']?${BUILD_META}\\b`, 'i')
const ASSET_PATH = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/

export function isSidecar(path: string): boolean {
  return /\.(?:br|gz)$/i.test(path)
}

export function isAsset(path: string): boolean {
  return path.startsWith(ASSETS) && ASSET_PATH.test(path.slice(ASSETS.length)) && !isSidecar(path)
}

export function readMetadata(file: string): string {
  const info = lstatSync(file)
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_METADATA_BYTES) {
    throw new Error(`Invalid preview metadata file: ${file}`)
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
}

export function stamp(index: string, id: string): string {
  if (EXISTING_META.test(index) || !index.includes('<head>')) throw new Error('Invalid clean index')
  return index.replace('<head>', `<head><meta name="${BUILD_META}" content="${id}">`)
}

export function buildId(index: string): string | undefined {
  const id = STAMP.exec(index)?.[1]
  return id && BUILD_ID_PATTERN.test(id) ? id : undefined
}

export function originalIndex(index: string): string {
  return index.replace(STAMP, '')
}
