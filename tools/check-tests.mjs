// A zero exit code alone can mean that Vitest only ran a subset.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const required = new Map([
  ['tests/contract/driver.test.ts', 4],
  ['tests/contract/prepare.test.ts', 10],
  ['tests/contract/recorder.test.ts', 12],
  ['tests/contract/session.test.ts', 50],
  ['tests/consumer/compare.test.mjs', 2]
])
const dir = mkdtempSync(join(tmpdir(), 'speech-reports-'))
try {
  const report = join(dir, 'results.json')
  execFileSync('npm', ['test', '--', '--reporter=default', '--reporter=json', '--outputFile.json=' + report],
    { stdio: 'inherit' })
  const results = JSON.parse(readFileSync(report, 'utf8'))
  assert(results.success, 'Test runner failed')
  for (const [file, minimum] of required) {
    const matches = results.testResults.filter(suite => suite.name === realpathSync(file))
    assert.equal(matches.length, 1, 'Missing or duplicate suite: ' + file)
    assert(matches[0].assertionResults.length >= minimum, 'Incomplete suite: ' + file)
  }
  for (const suite of results.testResults) {
    assert(suite.status === 'passed' && suite.assertionResults.length > 0 &&
      suite.assertionResults.every(test => test.status === 'passed'), 'Skipped or failed test: ' + suite.name)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
