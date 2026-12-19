import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { mergeConfig, type Plugin } from 'vite'
import config from '../../vite.config.ts'
import { externalClear } from './external-clear.ts'
import { previewLog, traceLoads } from './navigation.ts'

const accessLog: Plugin = {
  name: 'webkit-preview-log',
  configurePreviewServer({ middlewares }) {
    mkdirSync(dirname(previewLog), { recursive: true })
    const log = createWriteStream(previewLog)
    let nextId = 0
    middlewares.use((request, response, next) => {
      const id = nextId++
      log.write(`${Date.now()} ${id} ${request.url}\n`)
      response.once('close', () => {
        const result = response.writableFinished ? response.statusCode : 'aborted'
        log.write(`${Date.now()} ${id} ${result}\n`)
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

export default mergeConfig(config, { plugins: [traceLoads && accessLog, browserSettings] })
