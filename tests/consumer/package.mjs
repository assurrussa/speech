// Pack from scratch and verify the actual contents of an offline consumer.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDemo } from '../../tools/build-demo.mjs'
import { installArchive } from './archive.mjs'

const read = file => readFileSync(file, 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const versions = [...read('CHANGELOG.md').matchAll(/^## (\d+\.\d+\.\d+)$/gm)].map(m => m[1])
assert.equal(versions[0], pkg.version, 'Add a release entry for the current package')
assert.equal(lock.version, pkg.version)
assert.equal(lock.packages[''].version, pkg.version)
assert.equal(pkg.private, undefined)
assert.equal(pkg.license, 'Apache-2.0')
assert.equal(lock.packages[''].license, pkg.license)
assert.ok(read('README.md').includes('npm install --save-exact ' + pkg.name + '@' + pkg.version))
assert.equal(pkg.dependencies, undefined, 'Review any new runtime dependency')

const root = mkdtempSync(join(tmpdir(), 'speech-package-'))
try {
  // Lifecycle hooks may be disabled by the caller. Always rebuild exactly once.
  execFileSync(process.execPath, ['tools/build.mjs'], { stdio: 'inherit' })
  execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', root], { stdio: 'inherit' })
  const archive = join(root, 'gratiflow-speech-' + pkg.version + '.tgz')
  installArchive(archive, root)
  const consumer = join(root, 'node_modules/@gratiflow/speech')
  const installed = JSON.parse(read(join(consumer, 'package.json')))
  assert.equal(installed.version, pkg.version)
  assert.equal(installed.private, undefined)
  assert.deepEqual(readFileSync(join(consumer, 'LICENSE')), readFileSync('LICENSE'))
  assert.equal(installed.license, pkg.license)
  for (const file of ['manifest.json', 'licenses/NOTICE.txt', 'licenses/Silero-VAD.txt', 'licenses/TinyASR.txt']) {
    const path = join('assets', file)
    assert.deepEqual(readFileSync(join(consumer, path)), readFileSync(path), path)
  }
  // Only the installed archive is in scope. Never copy a developer's models.
  for (const file of ['index.html', 'main.js', 'style.css']) copyFileSync(join('demo', file), join(root, file))
  const files = await buildDemo(root)
  const sw = read(join(root, 'dist/sw.js'))
  for (const path of files) assert.ok(sw.includes('/speech-demo/' + path))
  assert.ok(!sw.includes('/models/'))
  for (const name of ['worker-', 'pcm.worklet-']) {
    assert.equal(files.filter(path => path.startsWith('assets/' + name) && path.endsWith('.js')).length, 1, name)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
