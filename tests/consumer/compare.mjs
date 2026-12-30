import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

const words = text => text.toLowerCase().replaceAll('ё', 'е').match(/[а-яa-z0-9]+/g) ?? []

// Compute word edit distance with one rolling row. Never count the reference
// text or an empty result from a failed recognition as a successful test.
export function distance(expected, actual) {
  const row = Array.from({ length: actual.length + 1 }, (_, i) => i)
  for (const [i, source] of expected.entries()) {
    let diagonal = row[0]
    row[0] = i + 1
    for (const [j, target] of actual.entries()) {
      const prior = row[j + 1]
      row[j + 1] = Math.min(row[j] + 1, prior + 1, diagonal + Number(source !== target))
      diagonal = prior
    }
  }
  return row[actual.length]
}

export function readCases(path) {
  const dir = dirname(realpathSync(path))
  const cases = JSON.parse(readFileSync(path, 'utf8'))
  assert(Array.isArray(cases) && cases.length > 0, 'Expected a non-empty array of WAV references')
  const seen = new Set()
  return cases.map(({ wav, text }, index) => {
    assert(typeof wav === 'string' && /^[\w.-]+\.wav$/i.test(wav), 'Use a local WAV filename')
    const file = realpathSync(join(dir, wav))
    assert.equal(dirname(file), dir, 'WAV must be next to the manifest')
    const audio = readFileSync(file)
    assert(audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE', 'Expected WAV')
    const hash = createHash('sha256').update(audio).digest('hex')
    assert(!seen.has(hash), 'Duplicate recording at ' + (index + 1))
    seen.add(hash)
    assert(typeof text === 'string' && words(text).length, 'Missing reference at ' + (index + 1))
    return { audio, hash, text }
  })
}

export async function compare(page, cases) {
  let total = 0, edits = 0, exact = 0
  for (const [index, { audio, hash, text }] of cases.entries()) {
    const result = await page.evaluate(data => window.compare(data), audio.toString('base64'))
    assert.equal(result.test, hash, 'File-only driver received a different recording')
    assert(result.tinyasr?.trim() && words(result.tinyasr).length, 'No transcript at ' + (index + 1))
    const reference = words(text)
    const errors = distance(reference, words(result.tinyasr))
    total += reference.length
    edits += errors
    if (!errors) exact++
    console.log({ row: index + 1, words: reference.length, errors, ms: result.ms })
  }
  console.log({ recordings: cases.length, fileOnlyMatches: cases.length, tinyasrExact: exact,
    words: total, edits, wordErrorRate: edits / total })
}
