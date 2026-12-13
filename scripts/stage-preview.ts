import { copyFile, cp, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const target = process.argv[2]
if (!target) throw new Error('Usage: bun run preview:stage <empty directory>')
await mkdir(target, { recursive: true })
if ((await readdir(target)).length) throw new Error('Choose an empty preview directory.')
await cp('dist', join(target, 'dist'), { recursive: true })
await copyFile('scripts/preview-server.ts', join(target, 'server.ts'))
