import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const modules = [
  'index', 'capture', 'core/contract', 'core/session', 'browser/decode', 'browser/models',
  'browser/capture/recorder', 'browser/capture/pcm.worklet',
  'drivers/tinyasr/driver', 'drivers/tinyasr/transcript', 'drivers/tinyasr/worker'
]
const expected = [
  'package.json', 'README.md', 'LICENSE', 'tools/prepare.mjs', 'assets/manifest.json',
  'assets/licenses/NOTICE.txt', 'assets/licenses/Silero-VAD.txt', 'assets/licenses/TinyASR.txt',
  ...modules.flatMap(name => ['dist/' + name + '.js', 'dist/' + name + '.d.ts'])
].map(file => 'package/' + file).sort()
const worker = 'package/dist/drivers/tinyasr/worker.js'

function integrity(file) {
  return 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')
}

function validate(file) {
  const tar = (...args) => execFileSync('tar', args, { encoding: 'utf8' })
  const names = tar('-tzf', file).trimEnd().split('\n').sort()
  for (const name of expected) {
    if (!names.includes(name)) throw new Error('Missing package file: ' + name)
  }
  assert.deepEqual(names, expected, 'Unexpected or duplicate archive entries')
  assert(tar('-tvzf', file).trimEnd().split('\n').every(line => line.startsWith('-')),
    'Only regular files are allowed in the archive')
  const pkg = JSON.parse(tar('-xOzf', file, 'package/package.json'))
  assert.equal(pkg.name, '@gratiflow/speech')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.license, 'Apache-2.0')
  assert.deepEqual(pkg.publishConfig, { access: 'public', registry: 'https://registry.npmjs.org/' })
  const license = execFileSync('tar', ['-xOzf', file, 'package/LICENSE'])
  assert.equal(createHash('sha256').update(license).digest('hex'),
    'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30', 'Review package license')
  // An upstream model revision must be reviewed together with its notices.
  for (const [path, expectedHash] of Object.entries({
    'manifest.json': '942bd09cd192192c43383d711d0b3835fd1280edbea7f24c7b7fb012ec7e3843',
    'licenses/NOTICE.txt': '653b01637ce25957765d181640c2fc03c314fdf04923480e3a6544980fec0530',
    'licenses/TinyASR.txt': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
    'licenses/Silero-VAD.txt': '2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b'
  })) {
    const bytes = execFileSync('tar', ['-xOzf', file, 'package/assets/' + path])
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedHash, 'Review model or license: ' + path)
  }
  const entry = name => ({ types: './dist/' + name + '.d.ts', import: './dist/' + name + '.js' })
  assert.deepEqual(pkg.exports, {
    '.': entry('index'), './capture': entry('capture'), './tinyasr': entry('drivers/tinyasr/driver'),
    './manifest.json': './assets/manifest.json'
  })
  assert.deepEqual(pkg.bin, { 'gratiflow-speech-prepare': 'tools/prepare.mjs' })
  const manifest = JSON.parse(tar('-xOzf', file, 'package/assets/manifest.json'))
  assert.equal(manifest.id, 'tinyasr')
  assert.equal(manifest.version, 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84')
  assert.deepEqual(manifest.languages, ['ru', 'en', 'uk'])
  assert.deepEqual(manifest.files.map(item => item.name).sort(),
    ['en-ru-uk.tzf.gz', 'silero_vad.onnx.gz', 'tinyasr.wasm'])
}

function checkMissingWorker(file, root) {
  const temp = mkdtempSync(join(root, 'negative-'))
  try {
    execFileSync('tar', ['-xzf', file, '-C', temp])
    unlinkSync(join(temp, worker))
    const broken = join(temp, 'broken.tgz')
    execFileSync('tar', ['-czf', broken, ...expected.filter(name => name !== worker)],
      { cwd: temp, env: { ...process.env, COPYFILE_DISABLE: '1' } })
    assert.throws(() => validate(broken), { message: 'Missing package file: ' + worker })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export function installArchive(archive, root) {
  const sri = integrity(archive)
  validate(archive)
  checkMissingWorker(archive, root)
  validate(archive)
  assert.equal(integrity(archive), sri)

  const copy = join(root, 'speech.tgz')
  copyFileSync(archive, copy)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }), { flag: 'wx' })
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-global', '--no-audit', '--no-fund',
    '--package-lock', './speech.tgz'], { cwd: root, stdio: 'inherit' })
  const path = 'node_modules/@gratiflow/speech'
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  assert.equal(lock.packages[path].integrity, sri)
  assert.equal(realpathSync(join(root, path)), join(realpathSync(root), path))
  assert.equal(integrity(copy), sri)
  assert.equal(integrity(archive), sri)

  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { pathToFileURL } from 'node:url'
    const expected = pathToFileURL('node_modules/@gratiflow/speech/dist/index.js')
    assert.equal(import.meta.resolve('@gratiflow/speech'), expected.href)
    const touched = []
    for (const key of ['window', 'document', 'navigator', 'Worker', 'AudioContext',
      'AudioWorkletNode', 'MediaRecorder', 'caches', 'fetch', 'indexedDB']) {
      Object.defineProperty(globalThis, key, { get() { touched.push(key) } })
    }
    const api = await import('@gratiflow/speech')
    assert.equal(typeof api.createSpeech, 'function')
    assert.deepEqual(touched, [], 'Import touched browser APIs')
  `], { cwd: root, stdio: 'inherit' })
  console.log('Verified @gratiflow/speech', sri)
}
