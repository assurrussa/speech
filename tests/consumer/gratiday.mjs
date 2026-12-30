import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [, , archive, repo] = process.argv
assert(process.argv.length === 4 && archive.endsWith('.tgz'),
  'Usage: node tests/consumer/gratiday.mjs package.tgz path-to-gratiday-repo')
const revision = 'fc57cb9bdfc3ed76ca40c3c20f83e29ffb7fb2b5'
const suites = [
  'audio/recognitionPolicy',
  'components/AIAssistantDialog', 'components/SettingsVoiceSection', 'components/VoiceRecovery',
  'sync/flows', 'sync/voiceQueue',
  'views/CaptureLists', 'views/FullScreenEditors', 'views/IdeaCard', 'views/VoiceInput'
].map(name => 'src/' + name + '.test.ts')

const root = realpathSync(mkdtempSync(join(tmpdir(), 'speech-gratiday-')))
const app = join(root, 'pwa')
const read = path => readFileSync(path, 'utf8')
function npm(...args) {
  execFileSync('npm', args, { cwd: app, stdio: 'inherit',
    env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_global: 'false' } })
}

function prepare() {
  // Export only committed build inputs. Omit the old engine, capture code and
  // their internal unit tests (covered by the package's own test suite).
  const snapshot = join(root, 'app.tar')
  execFileSync('git', ['-C', repo, 'archive', '--output', snapshot, revision,
    'pwa/index.html', 'pwa/package.json', 'pwa/package-lock.json', 'pwa/vite.config.ts',
    'pwa/tsconfig.json', 'pwa/public', 'pwa/speech/manifest.json', 'pwa/src',
    ':!pwa/src/speech', ':!pwa/src/audio/recorder.ts', ':!pwa/src/audio/recorder.test.ts',
    ':!pwa/src/audio/pcm.worklet.ts', ':!pwa/src/audio/worklet.d.ts'])
  execFileSync('tar', ['-xf', snapshot, '-C', root])
  mkdirSync(join(app, 'src/speech'))
  writeFileSync(join(app, 'src/speech/index.ts'), `
import { createSpeech } from '@gratiflow/speech'
import { tinyASR } from '@gratiflow/speech/tinyasr'
export type { SpeechDriver, SpeechSession, SpeechRequest, SpeechOptions } from '@gratiflow/speech'
export const speech = createSpeech(tinyASR, {
  baseURL: '/app/speech/',
  cachePrefix: 'gratiday-speech:'
})
`)
  writeFileSync(join(app, 'src/audio/recorder.ts'), `
export { VoiceRecorder, type RecordedAudio, formatDuration, pickSupportedAudioMime } from '@gratiflow/speech/capture'
`)
}

function install() {
  const local = join(app, 'speech.tgz')
  copyFileSync(archive, local)
  npm('ci', '--ignore-scripts')
  npm('install', '--ignore-scripts', './speech.tgz')
  const pkg = join(app, 'node_modules/@gratiflow/speech')
  assert.equal(realpathSync(pkg), pkg, 'Expected a local installation without symlinks')
  const entry = JSON.parse(read(join(app, 'package-lock.json'))).packages['node_modules/@gratiflow/speech']
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(local)).digest('base64')
  assert.equal(entry.integrity, integrity, 'Installed package does not match the supplied tarball')
  console.log('Gratiday', revision, '@gratiflow/speech', entry.version, integrity)
}

function checkBuild() {
  const dist = join(root, 'internal/pwaassets/dist')
  const sw = read(join(dist, 'sw.js'))
  for (const file of JSON.parse(read(join(app, 'speech/manifest.json'))).files) {
    assert(!sw.includes(file.name), 'Unexpected model precache: ' + file.name)
  }
  const assets = readdirSync(join(dist, 'assets')).filter(name => name.endsWith('.js'))
    .map(name => ({ path: 'assets/' + name, code: read(join(dist, 'assets', name)) }))
  for (const marker of ['tinyasr_alloc', 'registerProcessor(']) {
    const matches = assets.filter(asset => asset.code.includes(marker))
    assert.equal(matches.length, 1, 'Expected one JS asset for ' + marker)
    const { path } = matches[0]
    assert(assets.some(asset => asset.path !== path && asset.code.includes('/app/' + path)),
      'Missing production URL /app/' + path)
    assert(sw.includes('"url":"' + path + '"'), 'Missing precache entry for ' + path)
    console.log('Precached /app/' + path)
  }
}

function checkSuites() {
  const report = join(root, 'results.json')
  npm('test', '--', ...suites, '--reporter=default', '--reporter=json', '--outputFile.json=' + report)
  const { testResults } = JSON.parse(read(report))
  for (const suite of suites) {
    const result = testResults.find(item => item.name === join(app, suite))
    assert(result?.assertionResults.length && result.assertionResults.every(test => test.status === 'passed'),
      'Missing, skipped or failed tests in ' + suite)
  }
}

try {
  prepare()
  install()
  npm('run', 'build')
  checkBuild()
  checkSuites()
} finally {
  rmSync(root, { recursive: true, force: true })
}
