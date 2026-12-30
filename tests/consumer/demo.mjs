import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { serveDemo } from '../../tools/demo.mjs'

assert.equal(process.argv.length, 3, 'Pass the short Russian WAV from the README')
const wav = realpathSync(process.argv[2])
const duration = Math.round(statSync(wav).size / 32)
assert(duration > 2000 && duration < 15000, 'Use 16 kHz 16-bit mono audio')
const server = await serveDemo(0)
let browser
try {
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--use-file-for-fake-audio-capture=' + wav] })
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } })
  const page = await context.newPage()
  const errors = []
  const downloads = []
  page.on('pageerror', error => errors.push(error.message))
  context.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/speech-demo/models/')) downloads.push(url.pathname)
    if (url.origin !== origin || request.method() !== 'GET') errors.push('Unexpected request')
  })
  await page.addInitScript(() => {
    window.tracks = []
    const media = navigator.mediaDevices
    const get = media.getUserMedia.bind(media)
    media.getUserMedia = async options => {
      if (window.deny) throw new DOMException('Denied', 'NotAllowedError')
      const stream = await get(options)
      window.tracks.push(...stream.getTracks())
      return stream
    }
  })
  await page.goto(origin + '/speech-demo/')
  await page.waitForSelector('#install:enabled')
  assert.deepEqual(downloads, [])
  await page.click('#install')
  await page.waitForSelector('#record')
  assert.equal(new Set(downloads).size, 3)
  assert.equal(await page.evaluate(() => window.tracks.length), 0)

  assert.deepEqual(await page.evaluate(async () => [
    (await navigator.serviceWorker.ready).scope, !!(await navigator.serviceWorker.getRegistration('/'))
  ]), [origin + '/speech-demo/', false])

  // Simulate a new build while an older tab still needs its worker URLs.
  const file = 'demo/dist/sw.js'
  const original = readFileSync(file, 'utf8')
  try {
    const next = original.replace("const cacheName = 'speech-demo-shell-", "const cacheName = 'speech-demo-shell-next-")
    assert.notEqual(next, original)
    writeFileSync(file, next)
    await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update() })
    await page.waitForFunction(async () => (await navigator.serviceWorker.ready).waiting?.state === 'installed')
    const second = await context.newPage()
    await second.goto(page.url())
    await second.waitForSelector('#record')
    await second.close()
    assert.equal(await page.evaluate(async () => (await caches.keys())
      .filter(name => name.startsWith('speech-demo-shell-')).length), 2)
  } finally {
    writeFileSync(file, original)
  }
  // Switch offline before the first microphone use, including worklet load.
  await context.setOffline(true)
  await page.evaluate(() => { window.deny = true })
  await page.click('#record')
  await page.getByText('Разрешите доступ к микрофону', { exact: false }).waitFor()
  await page.evaluate(() => { window.deny = false })
  await page.click('#record')
  await page.waitForSelector('#stop')
  await page.waitForTimeout(duration)
  await page.click('#stop')
  await page.waitForSelector('#record')
  const result = await page.inputValue('#transcript')
  // Check all parts of the utterance without relying on the spelling of a name.
  assert.match(result, /завтра утром.*позвон.*(?:10|десять) часов.*подтвердить время встречи/isu)
  await page.click('#record')
  await page.waitForSelector('#stop')
  await page.keyboard.press('Escape')
  assert.equal(await page.inputValue('#transcript'), result)
  assert.equal(await page.evaluate(() => window.tracks.length === 2 &&
    window.tracks.every(track => track.readyState === 'ended')), true)
  await page.reload()
  await page.waitForSelector('#record')
  assert.equal(await page.inputValue('#transcript'), '')
  await page.close()
  const fresh = await context.newPage()
  await fresh.goto(origin + '/speech-demo/')
  await fresh.waitForSelector('#record')
  await fresh.waitForFunction(async () => {
    const names = (await caches.keys()).filter(name => name.startsWith('speech-demo-shell-'))
    return names.length === 1 && names[0].startsWith('speech-demo-shell-next-')
  })
  assert.deepEqual(errors, [])
  console.log('Demo verified offline, including first recording, cancellation and reload')
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
  await once(server, 'close')
}
