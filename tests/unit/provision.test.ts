import { expect, test } from 'bun:test'
import { PYTHON, type Unit } from '../../src/session/catalog'
import type { Payload } from '../../src/session/download'
import { nextBatch } from '../../src/session/provision'

const payload = (name: string): Payload => ({ unit: { name } as Unit })
const names = (batch: readonly Payload[]) => batch.map((item) => item.unit.name)

test('an on-demand unit never shares a commit with the Python standard library', () => {
  const grep = payload('grep')
  const python = payload(PYTHON)
  const tar = payload('tar')
  const downloaded = [python, grep, tar]

  // Downloads still running: Python waits.
  expect(names(nextBatch(downloaded, false))).toEqual(['grep', 'tar'])
  // Every download finished: the other units still publish first, without Python.
  expect(names(nextBatch(downloaded, true))).toEqual(['grep', 'tar'])
  // Python publishes alone once nothing else is left.
  expect(names(nextBatch([python], true))).toEqual([PYTHON])
  expect(names(nextBatch([python], false))).toEqual([])
  expect(names(nextBatch([], true))).toEqual([])
})
