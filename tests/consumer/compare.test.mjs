import assert from 'node:assert/strict'
import { test } from 'vitest'
import { compare, distance } from './compare.mjs'

test('word errors count substitutions, omissions and insertions', () => {
  for (const [original, result, errors] of [
    ['кофе 130', 'кофе 130', 0], ['кофе 130', 'кофе 13', 1],
    ['сегодня чай', 'чай', 1], ['чай', 'не чай', 1], ['', 'вчера', 1],
    ['один два', '', 2], ['а б в г', 'а д г', 2]
  ]) {
    const tokens = s => s ? s.split(' ') : []
    assert.equal(distance(tokens(original), tokens(result)), errors)
  }
})

test('an incorrect test driver or a missing transcript cannot count as success', async () => {
  const cases = [{ audio: Buffer.from('audio'), hash: 'expected', text: 'кофе' }]
  const run = (test, tinyasr) => compare({ evaluate: async () => ({ test, tinyasr }) }, cases)
  await assert.rejects(run('other', 'кофе'), /different recording/)
  await assert.rejects(run('expected', ' '), /No transcript/)
})
