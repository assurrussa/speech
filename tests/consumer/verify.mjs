import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { compare, readCases } from './compare.mjs'
import { installArchive } from './archive.mjs'

const args = process.argv.slice(2)
const comparing = args[0] === '--compare'
if (comparing) args.shift()
assert.equal(args.length, 3, 'Expected package.tgz model-root ' + (comparing ? 'cases.json' : 'fixture.wav'))
const [archive, models, wav] = args.map(arg => resolve(arg))
const cases = comparing ? readCases(wav) : null
const base = '/nested/demo/'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'speech-consumer-')))
const dist = join(root, 'dist')

async function compile() {
  installArchive(archive, root)
  const require = createRequire(import.meta.url)
  copyFileSync(new URL('./fixture.mts', import.meta.url), join(root, 'main.ts'))
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--strict',
    '--module', 'esnext', '--moduleResolution', 'bundler', '--target', 'es2022', 'main.ts'],
  { cwd: root, stdio: 'inherit' })
  writeFileSync(join(root, 'index.html'), '<script type="module" src="./main.ts"></script>')
  await build({ root, base, configFile: false, publicDir: false })
  const scripts = readdirSync(join(dist, 'assets')).map(name => 'assets/' + name)
  assert(scripts.some(name => name.startsWith('assets/worker-')))
  assert(scripts.some(name => name.startsWith('assets/pcm.worklet-')))
  for (const script of scripts) {
    assert(script.endsWith('.js') && readFileSync(join(dist, script)).length < 100000, script)
  }
  // Serve a standalone app shell. There is deliberately no runtime model cache in this SW.
  const shell = ['', ...scripts].map(path => base + path)
  writeFileSync(join(dist, 'sw.js'), `
    self.addEventListener('install', event => event.waitUntil(
      caches.open('shell').then(cache => cache.addAll(${JSON.stringify(shell)}))
    ))
    self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
    self.addEventListener('fetch', event => event.respondWith(
      caches.open('shell').then(cache => cache.match(event.request)).then(hit => hit || fetch(event.request))
    ))
  `)
  execFileSync(join(root, 'node_modules/.bin/gratiflow-speech-prepare'), [join(dist, 'models'), models],
    { cwd: root, stdio: 'inherit' })
  const manifest = JSON.parse(readFileSync(join(root, 'node_modules/@gratiflow/speech/assets/manifest.json')))
  const assets = manifest.files.map(f => base + 'models/' + manifest.version + '/' + f.name)
  return { shell, assets }
}

async function verify({ shell, assets }) {
  const downloaded = []
  const server = createServer((request, response) => {
    const url = request.url.split('?')[0]
    if (![...shell, ...assets, base + 'sw.js'].includes(url)) {
      response.writeHead(404).end()
      return
    }
    if (assets.includes(url)) downloaded.push(url)
    const type = url === base ? 'text/html' : url.endsWith('.js') ? 'text/javascript'
      : url.endsWith('.wasm') ? 'application/wasm' : 'application/gzip'
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
    response.end(readFileSync(join(dist, url.slice(base.length) || 'index.html')))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let browser, timeout
  try {
    const url = 'http://127.0.0.1:' + server.address().port + base
    const recording = cases ? null : readFileSync(wav)
    const durationMs = recording && Math.round(recording.length / 32) // 16-bit mono at 16 kHz
    if (!cases) assert(durationMs > 2000 && durationMs < 15000, 'Use the short Russian WAV from the README')
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
      args: cases ? [] : ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required', '--use-file-for-fake-audio-capture=' + wav] })
    timeout = setTimeout(() => { void browser.close() }, 180000)
    const context = await browser.newContext()
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(url)
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('./sw.js')
      await navigator.serviceWorker.ready
    })
    assert.deepEqual(downloaded, [], 'No model fetch during import or precache')
    assert.equal(await page.evaluate(() => window.install()), 36223773)
    assert.deepEqual(downloaded.sort(), assets.sort())
    // Both tabs share a previously probed model. Spoil just one file, keeping
    // both its size and the ready marker intact. No other files may be fetched.
    const other = await context.newPage()
    other.on('pageerror', error => errors.push(error.message))
    await other.goto(url)
    assert.equal(await other.evaluate(() => window.ready()), true)
    const wasm = assets.find(path => path.endsWith('.wasm'))
    await other.evaluate(async path => {
      const key = (await caches.keys()).find(name => name.startsWith('demo-speech:'))
      const cache = await caches.open(key)
      const bytes = new Uint8Array(await (await cache.match(path)).arrayBuffer())
      bytes[0] ^= 1
      await cache.put(path, new Response(bytes))
    }, wasm)
    downloaded.length = 0
    const tabs = [page, other]
    assert.deepEqual(await Promise.all(tabs.map(tab => tab.evaluate(() => window.ready()))), [false, false])
    assert.deepEqual(await Promise.all(tabs.map(tab => tab.evaluate(() => window.install()))), [36223773, 36223773])
    assert.deepEqual([...new Set(downloaded)], [wasm])
    assert.deepEqual(await Promise.all(tabs.map(tab => tab.evaluate(() => window.ready()))), [true, true])
    const keys = await page.evaluate(async () => {
      const key = (await caches.keys()).find(name => name.startsWith('demo-speech:'))
      return (await (await caches.open(key)).keys()).map(request => new URL(request.url).pathname)
    })
    assert.deepEqual(keys.sort(), [...assets, wasm.replace(/tinyasr[.]wasm$/, 'ready')].sort())
    await other.close()
    console.log('Both tabs repaired the corrupt WASM without reloading weights')
    await context.setOffline(true)
    server.close()
    await page.reload()
    assert.equal(await page.evaluate(() => fetch('./uncached').then(() => false, () => true)), true)
    assert.equal(await page.evaluate(() => window.ready()), true)
    const checkFiles = async () => assert.deepEqual(await page.evaluate(() => window.fileOnly()),
      { a: 'one', b: 'two', count: 2, removed: true, ready: true })
    await checkFiles()
    await assert.rejects(page.evaluate(() => window.fileOnly(true)), /Unexpected push on file-only driver/)
    await checkFiles()
    if (cases) {
      await compare(page, cases)
      assert.deepEqual(errors, [])
      return
    }
    const text = await page.evaluate(data => window.file(data), recording.toString('base64'))
    const live = await page.evaluate(duration => window.live(duration), durationMs)
    console.log('Offline Chromium', browser.version(), { text, live })
    for (const result of [text, live.text]) {
      assert.match(result, /завтра|утром|позвонить/iu)
      assert.match(result, /время|встреч/iu)
    }
    assert(live.bytes > 0 && live.frames > 0 && !live.incomplete)
    assert.deepEqual(errors, [])
  } finally {
    clearTimeout(timeout)
    if (server.listening) server.close()
    await browser?.close()
  }
}

try {
  await verify(await compile())
} finally {
  rmSync(root, { recursive: true, force: true })
}
