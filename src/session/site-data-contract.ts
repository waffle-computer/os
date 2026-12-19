/**
 * The request that deletes everything this site stored, shared by the page and the servers that
 * answer it. A server may answer it only for this site's own pages: see `clearSiteData` in
 * `scripts/preview-server.ts`.
 */
export const CLEAR_SITE_DATA_PATH = '/clear-site-data'
export const CLEAR_SITE_DATA_METHOD = 'POST'
export const CLEAR_SITE_DATA_HEADER = 'Clear-Site-Data'
/** The directive for OPFS, IndexedDB and web storage. The header's grammar includes the quotes. */
export const CLEAR_STORAGE = '"storage"'
