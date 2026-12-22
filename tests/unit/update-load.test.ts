import { expect, test } from 'bun:test'
import { BUILD_HEADER } from '../../scripts/preview-contract'
import { LoadEvidence } from '../../src/update/load'
import { assetPath, changed } from '../../src/update/verify'

const origin = 'https://os.example'
const target = '/assets/runtime-C1XgUV7c.js'
const dependency = '/assets/outbound-qL2EIY3X.js'
const unrelated = '/assets/wafflify-a-b_cDEF.js'
const emulator = '/assets/ghostty-vt-ejKoQTsH.wasm'
const original = new TypeError('Importing a module script failed.')
const a = 'a'.repeat(64)
const b = 'b'.repeat(64)

function setup() {
  const owner = new AbortController()
  const answer = Promise.withResolvers<boolean>()
  const checks: string[] = []
  const evidence = new LoadEvidence(
    new Set([target, dependency, emulator]),
    (path) => {
      checks.push(path)
      return answer.promise
    },
    owner.signal,
  )
  evidence.preload(original)
  return { evidence, owner, answer, checks }
}

for (const late of [true, false]) {
  test(`a required link can fail ${late ? 'after' : 'before'} its owner rejects`, async () => {
    const { evidence, checks, answer } = setup()
    evidence.link(target, true)
    evidence.link(unrelated, false)
    if (!late) evidence.link(dependency, false)
    expect(checks).toEqual([])
    const result = evidence.verify(original)
    evidence.link(dependency, false)
    evidence.link(dependency, false)
    expect(checks).toEqual([dependency])
    answer.resolve(true)
    expect(await result).toBe(true)
    expect(evidence.signal.aborted).toBe(true)
  })
}

test('a file that loads after it failed explains nothing', async () => {
  const { evidence, checks, answer } = setup()
  evidence.link(target, false)
  evidence.link(target, true)
  evidence.link(dependency, false)
  const result = evidence.verify(original)
  expect(checks).toEqual([dependency])
  evidence.link(dependency, true)
  answer.resolve(true)
  await Bun.sleep(0)
  evidence.close()
  expect(await result).toBe(false)
})

test('a file that loaded once can still be missing later', async () => {
  const { evidence, checks, answer } = setup()
  evidence.link(target, true)
  evidence.link(target, false)
  const result = evidence.verify(original)
  expect(checks).toEqual([target])
  answer.resolve(true)
  expect(await result).toBe(true)
})

test('the check of an earlier failure says nothing about a later one', async () => {
  const answers: PromiseWithResolvers<boolean>[] = []
  const evidence = new LoadEvidence(new Set([target]), () => {
    const answer = Promise.withResolvers<boolean>()
    answers.push(answer)
    return answer.promise
  })
  evidence.preload(original)
  evidence.link(target, false)
  const result = evidence.verify(original)
  evidence.link(target, true)
  evidence.link(target, false)
  expect(answers).toHaveLength(2)
  answers[1]!.resolve(false)
  answers[0]!.resolve(true)
  await Bun.sleep(0)
  evidence.close()
  expect(await result).toBe(false)
})

test('neither a caught wrapper nor a successful fallback proposes an update', () => {
  const { evidence, checks } = setup()
  evidence.link(dependency, false)
  expect(evidence.verify(new TypeError(original.message))).toBeUndefined()
  expect(evidence.signal.aborted).toBe(true)
  expect(checks).toEqual([])
  const fallback = setup()
  fallback.evidence.link(target, false)
  fallback.evidence.close()
  expect(fallback.evidence.verify(original)).toBeUndefined()
  expect(fallback.checks).toEqual([])
})

test('a successful file and an unrelated missing file cannot explain an evaluation error', async () => {
  const { evidence, owner, checks } = setup()
  evidence.link(target, true)
  evidence.link(unrelated, false)
  const result = evidence.verify(original)
  owner.abort()
  expect(await result).toBe(false)
  expect(checks).toEqual([])
})

test('replacement cancels a stalled HEAD and no later observation can revive it', async () => {
  const { evidence, owner, checks, answer } = setup()
  evidence.link(target, false)
  const result = evidence.verify(original)
  owner.abort()
  evidence.link(dependency, false)
  answer.resolve(true)
  expect(await result).toBe(false)
  expect(checks).toEqual([target])
})

for (const updated of [true, false]) {
  test(`a failed download is settled by its own file alone (updated=${updated})`, async () => {
    const { evidence, checks, answer } = setup()
    evidence.link(target, false)
    const result = evidence.verify(new Error('HTTP 404'), [Promise.resolve(emulator)])
    evidence.link(dependency, false)
    await Promise.resolve()
    expect(checks).toEqual([emulator])
    answer.resolve(updated)
    expect(await result).toBe(updated)
    expect(evidence.signal.aborted).toBe(true)
  })
}

test('either of two failed downloads can prove the update', async () => {
  const bridge = Promise.withResolvers<string>()
  const checks: string[] = []
  const evidence = new LoadEvidence(new Set([emulator, target]), async (path) => {
    checks.push(path)
    return path === target
  })
  const result = evidence.verify(new Error('HTTP 404'), [Promise.resolve(emulator), bridge.promise])
  await Bun.sleep(0)
  expect(checks).toEqual([emulator])
  bridge.resolve(target)
  expect(await result).toBe(true)
  expect(checks).toEqual([emulator, target])
})

test('files that arrived or belong to another load prove nothing', async () => {
  const { evidence, checks } = setup()
  const downloads = [Promise.resolve(undefined), Promise.resolve(unrelated)]
  expect(await evidence.verify(new Error('Bad magic number'), downloads)).toBe(false)
  expect(checks).toEqual([])
})

test('only a literal local hashed module or stylesheet is eligible', () => {
  for (const path of [target, unrelated, emulator, '/assets/desktop-DMLdVLkb.css'])
    expect(assetPath(origin + path, origin)).toBe(path)
  for (const url of [
    'https://user:pw@os.example' + target,
    'https://other.example' + target,
    origin + '.evil' + target,
    origin + target + '?v=2',
    origin + target + '#next',
    origin + '/assets/../' + target,
    origin + '/assets/x-C1XgUV7c.js%3f',
    origin + '/demos/unit-12345678.js',
    origin + '/assets/worker.js',
    origin + '/assets/program.wasm',
    origin + '/assets/program-12345678.woff2',
    origin + '/assets/x-12345678.js.br',
  ])
    expect(assetPath(url, origin)).toBeUndefined()
})

test('proof needs the same address, a real 404 and a different valid stamp', async () => {
  const url = origin + target
  const signal = new AbortController().signal
  const answer = async (status: number, id: string, path = url, redirected = false) =>
    changed(
      url,
      a,
      signal,
      async (requested, init) => {
        expect(requested).toBe(url)
        expect(init).toEqual({
          method: 'HEAD',
          mode: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal,
        })
        return { url: path, status, redirected, headers: new Headers({ [BUILD_HEADER]: id }) }
      },
      origin,
    )
  expect(await answer(404, b)).toBe(true)
  for (const id of [a, '', 'b'.repeat(63), b.toUpperCase()])
    expect(await answer(404, id)).toBe(false)
  for (const status of [200, 301, 401, 500, 502]) expect(await answer(status, b)).toBe(false)
  expect(await answer(404, b, url, true)).toBe(false)
  expect(await answer(404, b, origin + dependency)).toBe(false)
  const offline = async () => {
    throw new TypeError('Offline')
  }
  expect(await changed(url, a, signal, offline, origin)).toBe(false)
})
