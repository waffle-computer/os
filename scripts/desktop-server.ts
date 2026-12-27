import { join } from 'node:path'
import { preview } from './preview-server'

preview(join(import.meta.dir, '../dist/desktop'))
