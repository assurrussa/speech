import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const model = 'model bytes'
const file = {
  name: 'model.gz',
  path: 'models/model.gz',
  size: Buffer.byteLength(model),
  sha256: createHash('sha256').update(model).digest('hex'),
}
let root: string
let target: string
let source: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'speech-prepare-'))
  target = join(root, 'out/revision', file.name)
  source = join(root, 'local/revision', file.name)
  for (const dir of ['tools', 'assets/licenses', 'local/revision', 'out/revision']) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  copyFileSync(new URL('../../tools/prepare.mjs', import.meta.url), join(root, 'tools/prepare.mjs'))
  writeFileSync(join(root, 'assets/manifest.json'), JSON.stringify({ version: 'revision', files: [file] }))
  writeFileSync(join(root, 'assets/licenses/NOTICE.txt'), 'license')
  writeFileSync(join(root, 'mock.mjs'), `
    globalThis.fetch = async url => {
      console.log('fetch', url)
      return new Response(process.env.MODEL)
    }
  `)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[], response = model) {
  return spawnSync(process.execPath, ['--import', './mock.mjs', 'tools/prepare.mjs', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, MODEL: response },
  })
}

it.each([[], [''], ['out', ''], ['out', 'local', 'extra']].map(args => ({ args })))('rejects invalid arguments $args', ({ args }) => {
  const result = run(args)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Usage:')
  expect(result.stdout).not.toContain('fetch')
})

it('repairs corrupt output offline and reuses a verified model without the source', () => {
  writeFileSync(target, 'MODEL BYTES')
  writeFileSync(source, model)
  const result = run(['out', 'local'])
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).not.toContain('fetch')
  expect(readFileSync(target, 'utf8')).toBe(model)
  expect(readFileSync(join(root, 'out/revision/NOTICE.txt'), 'utf8')).toBe('license')
  utimesSync(target, 1, 1)
  rmSync(source)
  const cached = run(['out', 'local'])
  expect(cached.status, cached.stderr).toBe(0)
  expect(cached.stdout).not.toContain('fetch')
  expect(statSync(target).mtimeMs).toBe(1000)
})

it.each([undefined, 'MODEL BYTES', 'short'])('preserves existing output on invalid local input %s', input => {
  writeFileSync(target, 'previous')
  if (input !== undefined) writeFileSync(source, input)
  const result = run(['out', 'local'])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(file.name)
  expect(result.stdout).not.toContain('fetch')
  expect(readFileSync(target, 'utf8')).toBe('previous')
  expect(readdirSync(join(root, 'out/revision'))).toEqual([file.name])
})

it('checks the declared size independently of the hash', () => {
  writeFileSync(join(root, 'assets/manifest.json'), JSON.stringify({ version: 'revision', files: [{ ...file, size: file.size + 1 }] }))
  const result = run(['out'])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Invalid speech asset')
})

it('downloads only from the pinned revision and verifies bytes before installation', () => {
  const bad = run(['out'], 'MODEL BYTES')
  expect(bad.status).toBe(1)
  expect(bad.stderr).toContain('Invalid speech asset')
  expect(readdirSync(join(root, 'out/revision'))).toEqual([])
  const good = run(['out'])
  expect(good.status, good.stderr).toBe(0)
  expect(good.stdout).toContain('fetch https://raw.githubusercontent.com/dkaraush/tinyasr/revision/models/model.gz')
  expect(readFileSync(target, 'utf8')).toBe(model)
})
