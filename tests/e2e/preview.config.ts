import { appendFileSync, createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { mergeConfig, type Plugin } from 'vite'
import config from '../../vite.config.ts'
import { externalClear } from './external-clear.ts'
import { extractNavToken, formatNavCompletion, previewLog, traceLoads } from './navigation.ts'

const Platform = {
  Linux: 'linux',
} as const

const logNavCompletions = Boolean(traceLoads) || process.platform === Platform.Linux

const accessLog: Plugin = {
  name: 'webkit-preview-log',
  configurePreviewServer({ middlewares }) {
    mkdirSync(dirname(previewLog), { recursive: true })
    const log = traceLoads ? createWriteStream(previewLog, { flags: 'a' }) : undefined
    let nextId = 0
    middlewares.use((request, response, next) => {
      const id = nextId++
      const url = request.url ?? '/'
      const navToken = extractNavToken(request.headers.referer)
      if (log) log.write(`${Date.now()} ${id} ${url}\n`)
      response.once('close', () => {
        const result = response.writableFinished ? response.statusCode : 'aborted'
        if (navToken) {
          appendFileSync(previewLog, formatNavCompletion(Date.now(), id, result, url, navToken))
          return
        }
        if (log) log.write(`${Date.now()} ${id} ${result}\n`)
      })
      next()
    })
  },
}

// Firefox and WebKit ignore Clear-Site-Data on a synthetic Playwright response.
const browserSettings: Plugin = {
  name: 'e2e-browser-settings',
  configurePreviewServer({ middlewares }) {
    middlewares.use((request, response, next) => {
      if (request.url !== externalClear.path || request.method !== externalClear.method)
        return next()
      if (request.headers['sec-fetch-site'] !== 'same-origin') return next()
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Clear-Site-Data', '"storage"')
      response.end()
    })
  },
}

export default mergeConfig(config, { plugins: [logNavCompletions && accessLog, browserSettings] })
