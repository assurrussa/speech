import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { createReadStream, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import manifest from '../assets/manifest.json' with { type: 'json' }
import { buildDemo, demoPath } from './build-demo.mjs'

export async function serveDemo(port) {
  const assets = await buildDemo('demo')
  const files = new Map([[demoPath, 'demo/dist/index.html']])
  for (const path of ['sw.js', ...assets]) files.set(demoPath + path, join('demo/dist', path))
  for (const { name } of manifest.files) {
    const relative = 'models/' + manifest.version + '/' + name
    const path = join('demo/public', relative)
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error('Выполните npm run demo:prepare')
    files.set(demoPath + relative, path)
  }
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
    '.gz': 'application/gzip', '.wasm': 'application/wasm' }
  const server = createServer((request, response) => {
    const path = files.get(request.url)
    if (request.method !== 'GET' || !path || request.headers.host !== '127.0.0.1:' + server.address().port) {
      response.writeHead(404).end()
      return
    }
    // The decoder consumes the original .gz bytes and checks their SHA-256.
    response.setHeader('Content-Type', mime[extname(path)] ?? 'application/octet-stream')
    response.setHeader('Cache-Control', 'no-store')
    createReadStream(path).on('error', () => response.writeHead(404).end()).pipe(response)
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await serveDemo(4173)
  console.log('http://127.0.0.1:4173' + demoPath)
}
