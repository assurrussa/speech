import type { ModelPackage, Resources, SpeechOptions } from '../core/contract.js'

interface ModelLocation {
  model: ModelPackage
  path: string
  cachePrefix: string
  cacheName: string
}

export function modelLocation(model: ModelPackage, { baseURL, cachePrefix }: SpeechOptions): ModelLocation {
  // Deletion is by namespace. No valid namespace can be a prefix of another.
  if (!/^[^:\s]+:$/.test(cachePrefix)) throw new Error('Некорректный префикс кеша модели.')
  if (!baseURL.trim() || /[?#]/.test(baseURL)) throw new Error('Укажите каталог модели.')
  const path = baseURL.replace(/\/+$/, '') + '/' + model.version + '/'
  return { model, path, cachePrefix, cacheName: cachePrefix + model.id + ':' + model.version }
}

async function verified(file: ModelPackage['files'][number], bytes: ArrayBuffer) {
  if (bytes.byteLength === file.size) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    if (Array.from(hash, value => value.toString(16).padStart(2, '0')).join('') === file.sha256) return bytes
  }
  throw new Error('Файл модели повреждён. Скачайте модель заново.')
}

export async function readModel({ model, path, cacheName }: ModelLocation): Promise<Resources> {
  const missing = new Error('Сначала скачайте модель распознавания.')
  if (!await caches.match(path + 'ready', { cacheName })) throw missing
  const cache = await caches.open(cacheName)
  const files: Resources = {}
  for (const file of model.files) {
    const response = await cache.match(path + file.name)
    if (!response) throw missing
    files[file.name] = await verified(file, await response.arrayBuffer())
  }
  // Repair may have invalidated the marker while we were reading files.
  if (!await cache.match(path + 'ready')) throw missing
  return files
}

// Serialize only cache mutations. Neither a stalled fetch nor a driver probe
// holds up another tab. Without Web Locks we can coordinate this realm only.
const localWrites = new Map<string, Promise<void>>()
async function write(cacheName: string, signal: AbortSignal, action: () => Promise<void>) {
  const locks = globalThis.navigator?.locks
  if (locks) return locks.request('speech:' + cacheName, { signal }, action)
  const pending = (localWrites.get(cacheName) ?? Promise.resolve()).catch(() => {}).then(() => {
    signal.throwIfAborted()
    return action()
  })
  localWrites.set(cacheName, pending)
  try { await pending } finally {
    if (localWrites.get(cacheName) === pending) localWrites.delete(cacheName)
  }
}

export async function installModel({ model, path, cacheName }: ModelLocation, signal: AbortSignal, progress: (bytes: number) => void,
  probe: (files: Resources) => Promise<void>) {
  const files: Resources = {}
  // Every tab writes only verified, identical bytes to this immutable version.
  // Keep the files on interruption so a retry needs space for just one copy.
  const cache = await caches.open(cacheName)
  const ready = path + 'ready'
  async function cached(url: string, file: ModelPackage['files'][number]) {
    const previous = await cache.match(url)
    return previous?.arrayBuffer().then(data => verified(file, data)).catch(() => undefined)
  }
  let received = 0
  for (const file of model.files) {
    signal.throwIfAborted()
    const url = path + file.name
    const bytes = await cached(url, file)
    if (bytes) {
      files[file.name] = bytes
      received += file.size
      progress(received)
      continue
    }
    signal.throwIfAborted()
    const response = await fetch(url, { signal, cache: 'no-store', redirect: 'error' })
    if (!response.ok || !response.body) throw new Error('Не удалось скачать модель. Проверьте подключение.')
    const reader = response.body.getReader()
    const buffer = new Uint8Array(file.size)
    let offset = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length > file.size - offset) {
        await reader.cancel()
        throw new Error('Неверный размер модели.')
      }
      buffer.set(value, offset)
      offset += value.length
      received += value.length
      progress(received)
    }
    files[file.name] = await verified(file, offset === file.size ? buffer.buffer : buffer.buffer.slice(0, offset))
    signal.throwIfAborted()
    await write(cacheName, signal, async () => {
      // A faster tab could have repaired and probed this file while we were
      // downloading it. Never revoke its marker or stage a second copy.
      if (await cache.match(ready)) {
        if (await cached(url, file)) return
        signal.throwIfAborted()
        await cache.delete(ready)
      }
      await cache.put(url, new Response(files[file.name]))
    })
  }
  signal.throwIfAborted()
  await probe(files)
  signal.throwIfAborted()
  await write(cacheName, signal, () => cache.put(ready, new Response('1')))
}

export async function hasStoredModels({ cachePrefix }: ModelLocation) {
  try {
    for (const name of await caches.keys()) {
      if (!name.startsWith(cachePrefix)) continue
      const cache = await caches.open(name)
      if ((await cache.keys()).length) return true
    }
  } catch { /* Cache Storage may be disabled in this browser. */ }
  return false
}

export async function removeModels({ cachePrefix }: ModelLocation) {
  const keys = (await caches.keys()).filter(name => name.startsWith(cachePrefix))
  await Promise.all(keys.map(name => caches.delete(name)))
}
