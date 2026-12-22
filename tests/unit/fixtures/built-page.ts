import { BUILD_HEADER, BUILD_META } from '../../../scripts/preview-contract'
import { META_PREFIX, type Owner } from '../../../scripts/update-contract'

/** Gives `document` the tags that a build puts in the page: its ID, and the files of one load. */
export function markBuiltPage(owner: Owner, files: readonly string[]): void {
  const tags = new Map([
    [`meta[name="${BUILD_META}"]`, 'a'.repeat(64)],
    [`meta[name="${META_PREFIX}${owner}"]`, files.join(' ')],
  ])
  const find = (selector: string) => {
    const content = tags.get(selector)
    return content === undefined ? [] : [{ content }]
  }
  Object.assign(document, {
    querySelectorAll: find,
    querySelector: (selector: string) => find(selector)[0] ?? null,
  })
}

/** What another build answers for a file it does not have. */
export function missingFrom(url: string): Response {
  const headers = { [BUILD_HEADER]: 'b'.repeat(64) }
  return Object.defineProperty(new Response(null, { status: 404, headers }), 'url', { value: url })
}

/** `fetch` for a test: the answer comes from `reply`. */
export function fakeFetch(
  reply: (url: string, init: RequestInit) => Promise<Response>,
): typeof fetch {
  const request = (url: string | URL | Request, init: RequestInit = {}) =>
    reply(url instanceof Request ? url.url : url.toString(), init)
  return Object.assign(request, { preconnect: () => {} })
}
