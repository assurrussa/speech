import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'vite'

export const demoPath = '/speech-demo/'

export async function buildDemo(root) {
  await build({ root, base: './', publicDir: false, configFile: false })
  const dist = join(root, 'dist')
  const assets = readdirSync(join(dist, 'assets')).map(name => 'assets/' + name)
  const shell = [demoPath, ...assets.map(path => demoPath + path)]
  const hash = createHash('sha256').update(readFileSync(join(dist, 'index.html')))
    .update(JSON.stringify(shell)).digest('hex').slice(0, 16)
  // Vite emits separate URLs for the worker and the microphone worklet.
  // Wait for old tabs to close before retiring their hashed worker URLs.
  // Cache only the demo shell. The model requires a separate user action.
  writeFileSync(join(dist, 'sw.js'), `
    const shell = ${JSON.stringify(shell)}
    const cacheName = 'speech-demo-shell-${hash}'
    self.addEventListener('install', event => event.waitUntil((async () => {
      const cache = await caches.open(cacheName)
      await cache.addAll(shell)
    })()))
    self.addEventListener('activate', event => event.waitUntil((async () => {
      await self.clients.claim()
      for (const name of await caches.keys()) {
        if (name.startsWith('speech-demo-shell-') && name !== cacheName) await caches.delete(name)
      }
    })()))
    self.addEventListener('fetch', event => {
      const url = new URL(event.request.url)
      if (event.request.method !== 'GET' || url.origin !== self.location.origin || !shell.includes(url.pathname)) return
      event.respondWith(caches.match(event.request, { cacheName }).then(hit => hit || fetch(event.request)))
    })
  `)
  return assets
}
