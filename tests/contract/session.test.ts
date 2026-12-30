// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSpeech } from '../../src/index.js'
import { startCapture, VoiceRecorder } from '../../src/capture.js'
import { tinyASR } from '../../src/drivers/tinyasr/driver.js'
import { Transcript } from '../../src/drivers/tinyasr/transcript.js'
import type { SpeechDriver } from '../../src/index.js'

const local = { baseURL: '/app/speech/', cachePrefix: 'gratiday-speech:' }
const gratidaySpeech = createSpeech(tinyASR, local)
const testSpeech = (driver: SpeechDriver) => createSpeech(driver, local)

async function file(name: string) {
  const bytes = new TextEncoder().encode(name)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return { name, size: bytes.length, sha256: Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('') }
}
const fetchFile = vi.fn(async (url: string) => new Response(url.split('/').pop()))
const storage = new Map<string, Map<string, ArrayBuffer>>()
const put = vi.fn(async (data: Map<string, ArrayBuffer>, url: string, value: Response) => {
  data.set(url, await value.arrayBuffer())
})
const cache = {
  async match(url: string, { cacheName }: { cacheName: string }) {
    const bytes = storage.get(cacheName)?.get(url)
    if (bytes) return new Response(bytes)
  },
  async open(name: string) {
    if (!storage.has(name)) storage.set(name, new Map())
    const data = storage.get(name)!
    return {
      async keys() { return [...data.keys()] },
      async delete(url: string) { return data.delete(url) },
      async match(url: string) { return data.has(url) ? new Response(data.get(url)) : undefined },
      put: (url: string, value: Response) => put(data, url, value)
    }
  },
  async keys() { return [...storage.keys()] },
  async delete(name: string) { return storage.delete(name) }
}

class TestWorker {
  onmessage?: (event: {data: unknown}) => void
  terminate = vi.fn()
  postMessage({type, pcm, file}: {type: string; pcm?: Float32Array; file?: Float32Array}) {
    if (type === 'push') expect(pcm?.length).toBe(1600)
    if (type === 'finish') expect(file).toBeUndefined()
    const data = type === 'start' ? { type: 'ready' } : type === 'push'
      ? { type: 'partial', length: pcm!.length, text: this.preview++ ? 'В пятницу' : 'В пять' }
      : { type: 'final', text: 'В пятницу утром' }
    this.onmessage?.({ data })
  }
  preview = 0
}

const fake: SpeechDriver = {
  model: { id: 'alternate', version: 'v1', languages: ['ru'], files: [await file('new.dat')] },
  streaming: true, offline: true, supported: () => true,
  async open(_files, _language, partial) {
    let count = 0
    return {
      push() { partial(count++ ? 'В пятницу' : 'В пять') },
      async finish() { return 'В пятницу утром' },
      cancel() { partial('Старый ответ') }
    }
  }
}

beforeEach(() => {
  vi.stubGlobal('caches', cache)
  vi.stubGlobal('fetch', fetchFile)
  vi.stubGlobal('Worker', TestWorker)
  vi.stubGlobal('AudioWorkletNode', class {})
  storage.clear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

// A file-only driver must see the actual recording, even when two recordings
// have identical duration and size. No worker or live PCM is needed.
function fileDriver() {
  const push = vi.fn(() => { throw new Error('Unexpected streaming input') })
  const finish = vi.fn(async (recording?: Blob | Float32Array) => {
    if (!(recording instanceof Blob) || !recording.size) throw new Error('Missing recording')
    return recording.text()
  })
  const cancel = vi.fn()
  const driver: SpeechDriver = {
    ...fake, streaming: false,
    async open() { return { push, finish, cancel } }
  }
  return { driver, push, finish, cancel }
}

it('passes the original file once to a file-only driver without decoding or streaming', async () => {
  const { driver, push, finish, cancel } = fileDriver()
  const speech = testSpeech(driver)
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  cancel.mockClear()
  const decode = vi.fn(() => { throw new Error('Unexpected PCM decoding') })
  vi.stubGlobal('OfflineAudioContext', decode)
  for (const text of ['one', 'two']) {
    const blob = new Blob([text])
    await expect(speech.transcribe(blob, { language: 'ru', signal })).resolves.toBe(text)
    expect(finish.mock.lastCall?.[0]).toBe(blob)
  }
  expect(finish).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(push).not.toHaveBeenCalled()
  expect(decode).not.toHaveBeenCalled()
})

it('does not forward stray PCM frames to a file-only driver', async () => {
  const { driver, push } = fileDriver()
  const speech = testSpeech(driver)
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  const session = await speech.start({ language: 'ru', signal })
  session.push(new Float32Array([0.5]), 16000)
  expect(push).not.toHaveBeenCalled()
  await expect(session.finish(new Blob(['complete']))).resolves.toBe('complete')
})

it.each([undefined, new Blob(), new Float32Array(0)])('rejects empty file input before calling the driver (%#)', async input => {
  const { driver, finish, cancel } = fileDriver()
  const speech = testSpeech(driver)
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  cancel.mockClear()
  const session = await speech.start({ language: 'ru', signal })
  await expect(session.finish(input)).rejects.toThrow()
  expect(finish).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledOnce()
})

it('captures complete recordings without Web Audio for a file-only driver', async () => {
  const { driver, push, finish, cancel } = fileDriver()
  const speech = testSpeech(driver)
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  cancel.mockClear() // the installation probe has already closed
  const stop = vi.fn()
  const context = vi.fn(() => { throw new Error('Unexpected AudioContext') })
  vi.stubGlobal('AudioContext', context)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  const chunks = ['one', 'two']
  vi.stubGlobal('MediaRecorder', class {
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    start() { this.ondataavailable({ data: new Blob(['part-']) }) }
    stop() {
      this.ondataavailable({ data: new Blob([chunks.shift()!]) })
      this.onstop()
    }
  })
  for (const expected of ['part-one', 'part-two']) {
    const session = await speech.start({ language: 'ru', signal })
    const recorder = new VoiceRecorder()
    await recorder.start(speech.capabilities.streaming ? session.push : undefined, signal)
    const { blob } = await recorder.stop(signal)
    await expect(recorder.stop()).rejects.toThrow()
    await expect(session.finish(blob)).resolves.toBe(expected)
    await expect(session.finish(blob)).rejects.toThrow()
    session.cancel()
  }
  expect(context).not.toHaveBeenCalled()
  expect(push).not.toHaveBeenCalled()
  expect(finish).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(stop).toHaveBeenCalledTimes(2)
})

it.each([
  ['signal', false], ['cancel', false], ['signal', true], ['cancel', true]
] as const)('isolates a late result after %s during finish (streaming: %s)', async (action, streaming) => {
  const { driver, finish, cancel } = fileDriver()
  const speech = testSpeech({ ...driver, streaming })
  const first = new AbortController()
  await speech.install(first.signal, vi.fn())
  cancel.mockClear()
  let release!: (text: string) => void
  const delayed = new Promise<string>(resolve => { release = resolve })
  finish.mockReturnValueOnce(delayed)
  const old = await speech.start({ language: 'ru', signal: first.signal })
  const late = old.finish(new Blob(['old']))
  const outcome = late.catch(error => error)
  expect(finish).toHaveBeenCalledOnce()
  if (action === 'signal') first.abort()
  else old.cancel()
  expect(cancel).toHaveBeenCalledOnce()
  // The driver may never settle after cancellation. Do not release it until
  // the caller has already been notified, independently of the next session.
  const pending = new Promise(resolve => setTimeout(() => resolve('still waiting for the driver'), 0))
  await expect(Promise.race([outcome, pending])).resolves.toMatchObject({ name: 'AbortError' })
  const next = await speech.start({ language: 'ru', signal: new AbortController().signal })
  release('old')
  await expect(late).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledOnce()
  await expect(next.finish(new Blob(['new']))).resolves.toBe('new')
  expect(cancel).toHaveBeenCalledTimes(2)
})

const tiny = { ...tinyASR, model: { ...tinyASR.model, files: await Promise.all(tinyASR.model.files.map(f => file(f.name))) } }

it.each(['success', 'failure', 'abort'] as const)('terminates the TinyASR worker exactly once on %s', async mode => {
  const terminated = vi.fn()
  vi.stubGlobal('Worker', class extends TestWorker {
    terminate = terminated
    override postMessage(data: Parameters<TestWorker['postMessage']>[0]) {
      if (data.type !== 'finish' || mode === 'success') super.postMessage(data)
      else if (mode === 'failure') this.onmessage?.({ data: { type: 'error' } })
    }
  })
  const speech = testSpeech(tiny)
  const control = new AbortController()
  await speech.install(control.signal, vi.fn())
  expect(terminated).toHaveBeenCalledOnce()
  terminated.mockClear()
  const session = await speech.start({ language: 'ru', signal: control.signal })
  expect(terminated).not.toHaveBeenCalled()
  const pending = session.finish()
  if (mode === 'success') await expect(pending).resolves.toBe('В пятницу утром')
  else if (mode === 'failure') await expect(pending).rejects.toThrow('Ошибка распознавания')
  else {
    control.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  }
  expect(terminated).toHaveBeenCalledOnce()
  session.cancel()
  control.abort()
  expect(terminated).toHaveBeenCalledOnce()
})

describe.each([fake, tiny])(
  'speech contract $model.id', driver => {
    it('requires explicit installation, replaces previews, cancels and finishes only once', async () => {
      const speech = testSpeech(driver)
      const controller = new AbortController()
      const partial = vi.fn()
      const request = { language: 'ru', signal: controller.signal, onPartial: partial }
      expect(await speech.isReady()).toBe(false)
      await expect(speech.start(request)).rejects.toThrow('скачайте')
      expect(fetchFile).not.toHaveBeenCalled()
      const progress = vi.fn()
      await speech.install(controller.signal, progress)
      expect(progress).toHaveBeenLastCalledWith(speech.capabilities.size)
      expect(await speech.isReady()).toBe(true)
      const first = await speech.start(request)
      first.push(new Float32Array(4800), 48000)
      first.push(new Float32Array(4410), 44100)
      first.cancel()
      first.push(new Float32Array(4800), 48000)
      await expect(first.finish()).rejects.toThrow()
      expect(partial.mock.calls).toEqual([['В пять'], ['В пятницу']])
      const session = await speech.start(request)
      session.push(new Float32Array(1600), 16000)
      await expect(session.finish()).resolves.toBe('В пятницу утром')
      await expect(session.finish()).rejects.toThrow()
      expect(partial).toHaveBeenCalledTimes(3)
      expect(fetchFile).toHaveBeenCalledTimes(driver.model.files.length)
      await speech.remove()
      expect(await speech.isReady()).toBe(false)
    })
  }
)

it('uses the original Gratiday model URL and cache key without a download', async () => {
  const version = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84'
  const name = `gratiday-speech:tinyasr:${version}`
  const key = `/app/speech/${version}/ready`
  const entries = new Map([[key, new ArrayBuffer(1)]])
  storage.set(name, entries)
  const match = vi.spyOn(cache, 'match')
  try {
    expect(await gratidaySpeech.hasStoredModels()).toBe(true)
    expect(await gratidaySpeech.isReady()).toBe(false) // a marker alone is insufficient
    expect(match).toHaveBeenCalledWith(key, { cacheName: name })
    expect(fetchFile).not.toHaveBeenCalled()
  } finally { match.mockRestore() }
  // Seed the previous layout independently of installModel, with small verified files.
  for (const file of ['tinyasr.wasm', 'silero_vad.onnx.gz', 'en-ru-uk.tzf.gz']) {
    entries.set(`/app/speech/${version}/${file}`, new TextEncoder().encode(file).buffer)
  }
  const speech = testSpeech(tiny)
  const signal = new AbortController().signal
  expect(await speech.isReady()).toBe(true)
  await speech.install(signal, vi.fn())
  const session = await speech.start({ language: 'ru', signal })
  await expect(session.finish()).resolves.toBe('В пятницу утром')
  expect(fetchFile).not.toHaveBeenCalled()
  expect(put).not.toHaveBeenCalled()
})

it('isolates installs and removal across apps that share a driver and origin', async () => {
  const first = testSpeech(fake)
  const second = createSpeech(fake, { baseURL: '/nested/demo/models', cachePrefix: 'gratiday-speech-demo:' })
  const signal = new AbortController().signal
  await first.install(signal, vi.fn())
  expect(await second.hasStoredModels()).toBe(false)
  expect(await second.isReady()).toBe(false)
  await second.install(signal, vi.fn())
  expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(['/app/speech/v1/new.dat', '/nested/demo/models/v1/new.dat'])
  expect(storage.size).toBe(2)
  await first.remove()
  expect(await first.hasStoredModels()).toBe(false)
  expect(await second.isReady()).toBe(true)
  expect(await second.hasStoredModels()).toBe(true)
  await second.remove()
  expect(storage.size).toBe(0)
})

it.each(['', ' ', ':', 'gratiday-speech', 'gratiday-speech:nested:'])('rejects ambiguous cache prefix %j', cachePrefix => {
  expect(() => createSpeech(fake, { ...local, cachePrefix })).toThrow()
  expect(storage.size).toBe(0)
})

it.each(['', '  ', '/models?version=1', '/models#v1'])('rejects invalid model directory %j', baseURL => {
  expect(() => createSpeech(fake, { ...local, baseURL })).toThrow()
  expect(fetchFile).not.toHaveBeenCalled()
})

it('keeps the previous package through corruption, abort, insufficient storage and a failed probe', async () => {
  const prior = testSpeech(fake)
  const controller = new AbortController()
  await prior.install(controller.signal, vi.fn())
  const probe = vi.fn(fake.open)
  const next = testSpeech({ ...fake, model: { ...fake.model, version: 'v2' }, open: probe })
  const install = () => next.install(controller.signal, vi.fn())
  fetchFile.mockResolvedValueOnce(new Response('bad.dat'))
  await expect(install()).rejects.toThrow('повреждён')
  expect(await next.isReady()).toBe(false)
  const abort = new AbortController()
  await expect(next.install(abort.signal, () => abort.abort())).rejects.toMatchObject({ name: 'AbortError' })
  put.mockRejectedValueOnce(new DOMException('storage', 'QuotaExceededError'))
  await expect(install()).rejects.toMatchObject({ name: 'QuotaExceededError' })
  expect(probe).not.toHaveBeenCalled()
  probe.mockRejectedValueOnce(new Error('WASM'))
  await expect(install()).rejects.toThrow('WASM')
  expect(await next.isReady()).toBe(false)
  expect(await prior.isReady()).toBe(true)
  await install()
  expect(await next.isReady()).toBe(true)
  const files = storage.get('gratiday-speech:alternate:v2')!
  files.set('/app/speech/v2/new.dat', new ArrayBuffer(7))
  expect(await next.isReady()).toBe(false)
  fetchFile.mockClear()
  await install()
  expect(fetchFile).toHaveBeenCalledOnce()
  expect(await next.isReady()).toBe(true)
  files.delete('/app/speech/v2/new.dat')
  expect(await next.isReady()).toBe(false)
})

it('resumes after a tab closed during the probe with room for one package only', async () => {
  const speech = testSpeech(fake)
  expect(await speech.hasStoredModels()).toBe(false)
  const bytes = new TextEncoder().encode('new.dat').buffer
  const files = new Map([['/app/speech/v1/new.dat', bytes]])
  storage.set('gratiday-speech:alternate:v1', files)
  expect(await speech.hasStoredModels()).toBe(true)
  expect(await speech.isReady()).toBe(false)
  put.mockImplementationOnce(async (cache, url, value) => {
    if (url !== '/app/speech/v1/ready') throw new DOMException('storage', 'QuotaExceededError')
    cache.set(url, await value.arrayBuffer())
  })
  const progress = vi.fn()
  await speech.install(new AbortController().signal, progress)
  expect(progress).toHaveBeenLastCalledWith(bytes.byteLength)
  expect(await speech.isReady()).toBe(true)
  expect(fetchFile).not.toHaveBeenCalled()
  expect(put).toHaveBeenCalledOnce()
  expect(storage.size).toBe(1)
  expect(files.get('/app/speech/v1/new.dat')).toBe(bytes)
  await speech.remove()
  expect(await speech.hasStoredModels()).toBe(false)
})

it.each(['missing', 'damaged'])('requires a new successful probe when repairing a %s file', async failure => {
  const control = new AbortController()
  const probe = vi.fn(fake.open)
  const speech = testSpeech({ ...fake, open: probe })
  const install = () => speech.install(control.signal, vi.fn())
  await install()
  const entries = storage.get('gratiday-speech:alternate:v1')!
  const url = '/app/speech/v1/new.dat'
  if (failure === 'missing') entries.delete(url)
  else entries.set(url, new ArrayBuffer(7))
  expect(await speech.isReady()).toBe(false)
  probe.mockImplementationOnce(async () => {
    expect(await speech.isReady()).toBe(false)
    throw new Error('WASM')
  })
  await expect(install()).rejects.toThrow('WASM')
  expect(await speech.isReady()).toBe(false)
  await install()
  expect(await speech.isReady()).toBe(true)
})

it('keeps verified files after cancellation and fetches only missing files on retry', async () => {
  const files = [await file('part1'), await file('part2')]
  const speech = testSpeech({ ...fake, model: { ...fake.model, files } })
  const controller = new AbortController()
  await expect(speech.install(controller.signal, progress => {
    if (progress > files[0].size) controller.abort()
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(await speech.isReady()).toBe(false)
  expect(await speech.hasStoredModels()).toBe(true)
  fetchFile.mockClear()
  await speech.install(new AbortController().signal, vi.fn())
  expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(['/app/speech/v1/part2'])
  expect(await speech.isReady()).toBe(true)
})

it.each(['abort', 'finish'])('preserves one working offline package when overlapping installs %s', async action => {
  const first = testSpeech(fake)
  const control = new AbortController()
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const probe = vi.fn<SpeechDriver['open']>(async (...args) => {
    await wait
    return fake.open(...args)
  })
  const second = testSpeech({ ...fake, open: probe })
  const installing = second.install(control.signal, vi.fn())
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce())
  expect(await first.isReady()).toBe(false)
  await first.install(new AbortController().signal, vi.fn())
  expect(await first.isReady()).toBe(true)
  if (action === 'abort') control.abort()
  release()
  if (action === 'abort') await expect(installing).rejects.toMatchObject({ name: 'AbortError' })
  else await installing
  expect(await second.isReady()).toBe(true)
  expect(storage.size).toBe(1)
  expect(fetchFile).toHaveBeenCalledOnce()
  await first.remove()
  expect(storage.size).toBe(0)
  expect(await second.isReady()).toBe(false)
})

it.each(['cancel', 'abort with reason', 'abort after driver error'])('rejects a queued final on %s', async action => {
  const { driver, finish } = fileDriver()
  const speech = testSpeech(driver)
  const controller = new AbortController()
  await speech.install(controller.signal, vi.fn())
  const session = await speech.start({ language: 'ru', signal: controller.signal })
  if (action === 'abort after driver error') finish.mockRejectedValueOnce(new Error('driver failed'))
  else finish.mockResolvedValueOnce('late')
  const result = session.finish(new Blob(['old']))
  if (action === 'cancel') session.cancel()
  else {
    // Let the driver's result queue up before the caller resumes.
    await Promise.resolve()
    controller.abort(new Error('closed'))
  }
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})

it.each([false, true])('handles a synchronous driver error during finish (cancelled: %s)', async cancelled => {
  const { driver, finish } = fileDriver()
  const speech = testSpeech(driver)
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  const session = await speech.start({ language: 'ru', signal })
  const failure = new Error('driver failed')
  finish.mockImplementationOnce(() => { throw failure })
  const result = session.finish(new Blob(['voice']))
  if (cancelled) {
    session.cancel()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  } else await expect(result).rejects.toBe(failure)
})

it('rejects a late final even if a driver ignores cancellation', async () => {
  const speech = testSpeech(fake)
  const controller = new AbortController()
  await speech.install(controller.signal, vi.fn())
  const session = await speech.start({ language: 'ru', signal: controller.signal })
  const result = session.finish()
  session.cancel()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})

it('handles TinyASR pauses, partial corrections and full replacement without duplicating words', () => {
  const transcript = new Transcript()
  transcript.consume([{ type: 'partial', open: [{ text: 'Завтра' }], tail: [{text: 'упаду'}] }, {type:'eou'}])
  expect(transcript.text()).toBe('Завтра упаду')
  transcript.consume([{ type: 'commit', words: [{ text: 'Завтра утром' }] }, {type:'eou'},
    { type: 'partial', open: [], tail: [{ text: 'позвони' }] }])
  expect(transcript.text()).toBe('Завтра утром позвони')
  transcript.consume([{ type: 'replace', words: [{ text: 'Завтра утром позвонить Анне' }, {text: '.', join: true}] }])
  expect(transcript.text()).toBe('Завтра утром позвонить Анне.')
})

it.each(['finish', 'cancel', 'abort', 'error'] as const)('closes the capture and file-only engine on %s', async mode => {
  const { driver, push, finish, cancel } = fileDriver()
  const speech = testSpeech(driver)
  const controller = new AbortController()
  const signal = controller.signal
  await speech.install(signal, vi.fn())
  cancel.mockClear()
  const stop = vi.fn()
  const context = vi.fn(() => { throw new Error('Unexpected Web Audio') })
  vi.stubGlobal('AudioContext', context)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  let fail!: () => void
  const files = ['first', 'other']
  vi.stubGlobal('MediaRecorder', class {
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    onerror!: () => void
    start() { fail = () => this.onerror() }
    stop() {
      this.ondataavailable({ data: new Blob([files.shift()!]) })
      this.onstop()
    }
  })
  const capture = await startCapture(speech, { language: 'ru', signal })
  if (mode === 'finish') {
    const result = await capture.stop()
    expect(result.text).toBe('first')
    expect(finish.mock.lastCall?.[0]).toBe(result.audio.blob)
    const next = await startCapture(speech, { language: 'ru', signal })
    expect((await next.stop()).text).toBe('other')
  } else if (mode === 'error') fail()
  else if (mode === 'abort') controller.abort()
  else capture.cancel()
  await expect(capture.stop()).rejects.toMatchObject(mode === 'error' ?
    { message: 'Ошибка аудиозаписи' } : { name: 'AbortError' })
  capture.cancel()
  expect(context).not.toHaveBeenCalled()
  expect(push).not.toHaveBeenCalled()
  expect(finish).toHaveBeenCalledTimes(mode === 'finish' ? 2 : 0)
  expect(cancel).toHaveBeenCalledTimes(mode === 'finish' ? 2 : 1)
  expect(stop).toHaveBeenCalledTimes(mode === 'finish' ? 2 : 1)
})

it.each(['finish', 'cancel'])('recovers a lost stream tail from the complete recording on %s', async mode => {
  const stop = vi.fn(), discard = vi.fn(), prefix = vi.fn(async () => 'prefix')
  const complete = vi.fn(async () => 'complete')
  const open = vi.fn(fake.open)
  const speech = testSpeech({ ...fake, open })
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  open.mockResolvedValueOnce({ push: vi.fn(), finish: prefix, cancel: discard })
    .mockResolvedValueOnce({ push: vi.fn(), finish: complete, cancel: vi.fn() })
  const decode = vi.fn(async () => {
    if (mode === 'cancel') await new Promise(() => {})
    return { getChannelData: () => new Float32Array(1) }
  })
  vi.stubGlobal('OfflineAudioContext', class { decodeAudioData = decode })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  vi.stubGlobal('AudioContext', class {
    async resume() {}
    async close() {}
    audioWorklet = { async addModule() {} }
    createMediaStreamSource() { return { connect() {} } }
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = { postMessage() { throw new Error('worklet stopped') }, close() {} }
    connect() {}
    disconnect() {}
  })
  vi.stubGlobal('MediaRecorder', class {
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(['complete']) })
      this.onstop()
    }
  })
  const capture = await startCapture(speech, { language: 'ru', signal })
  const result = capture.stop()
  await expect(capture.stop()).rejects.toThrow('уже завершается')
  if (mode === 'cancel') {
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce())
    capture.cancel()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(complete).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledOnce()
    return
  }
  const { text, audio } = await result
  expect(text).toBe('complete')
  expect(await audio.blob.text()).toBe('complete')
  expect(decode).toHaveBeenCalledWith(await audio.blob.arrayBuffer())
  expect(stop).toHaveBeenCalledOnce()
  expect(discard).toHaveBeenCalledOnce()
  expect(prefix).not.toHaveBeenCalled()
  expect(complete).toHaveBeenCalledOnce()
})

it('releases the active microphone immediately on a fatal worker error', async () => {
  const track = vi.fn(), terminate = vi.fn(), onError = vi.fn()
  let crash!: () => void
  vi.stubGlobal('Worker', class extends TestWorker {
    override terminate = terminate
    onerror!: () => void
    constructor() { super(); crash = () => this.onerror() }
  })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: track }] }) } })
  vi.stubGlobal('MediaRecorder', class { start() {} })
  vi.stubGlobal('AudioContext', class {
    async resume() {}
    async close() {}
    audioWorklet = { async addModule() {} }
    createMediaStreamSource() { return { connect() {} } }
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = { close() {} }
    connect() {}
    disconnect() {}
  })
  const speech = testSpeech(tiny)
  const signal = new AbortController().signal
  await speech.install(signal, vi.fn())
  terminate.mockClear()
  const capture = await startCapture(speech, { language: 'ru', signal, onError })
  expect(track).not.toHaveBeenCalled()
  crash()
  expect(track).toHaveBeenCalledOnce()
  expect(terminate).toHaveBeenCalledOnce()
  expect(onError).toHaveBeenCalledOnce()
  await expect(capture.stop()).rejects.toThrow('Ошибка распознавания')
  capture.cancel()
  expect(track).toHaveBeenCalledOnce()
  expect(terminate).toHaveBeenCalledOnce()
})

it('resumes interrupted repairs with a stale ready marker without exposing unprobed files', async () => {
  const files = [await file('a'), await file('b')]
  const probe = vi.fn(fake.open)
  const speech = testSpeech({ ...fake, model: { ...fake.model, files }, open: probe })
  const install = () => speech.install(new AbortController().signal, vi.fn())
  await install()
  const entries = storage.get('gratiday-speech:alternate:v1')!
  for (const { name } of files) entries.delete('/app/speech/v1/' + name)
  const controller = new AbortController()
  await expect(speech.install(controller.signal, n => {
    if (n > files[0].size) controller.abort()
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(await speech.isReady()).toBe(false)
  fetchFile.mockClear()
  probe.mockRejectedValueOnce(new Error('probe failed'))
  await expect(install()).rejects.toThrow('probe failed')
  expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(['/app/speech/v1/b'])
  expect(await speech.isReady()).toBe(false)
  fetchFile.mockClear()
  await install()
  expect(fetchFile).not.toHaveBeenCalled()
  expect(await speech.isReady()).toBe(true)
  expect(entries.size).toBe(3)
})

it('replaces a corrupt file in place when only a single copy fits', async () => {
  const files = [await file('a'), await file('b')]
  const speech = testSpeech({ ...fake, model: { ...fake.model, files } })
  const install = () => speech.install(new AbortController().signal, vi.fn())
  await install()
  const entries = storage.get('gratiday-speech:alternate:v1')!
  entries.set('/app/speech/v1/a', new ArrayBuffer(1))
  const bounded = async (data: Map<string, ArrayBuffer>, url: string, value: Response) => {
    if (!data.has(url) && data.size >= 3) throw new DOMException('storage', 'QuotaExceededError')
    data.set(url, await value.arrayBuffer())
  }
  put.mockImplementationOnce(bounded).mockImplementationOnce(bounded)
  await install()
  expect(await speech.isReady()).toBe(true)
  expect(entries.size).toBe(3)
})

it('does not leave a second copy or revoke readiness when the slower repairing tab aborts', async () => {
  const files = [await file('a'), await file('b')]
  const speech = testSpeech({ ...fake, model: { ...fake.model, files } })
  const install = () => speech.install(new AbortController().signal, vi.fn())
  await install()
  const entries = storage.get('gratiday-speech:alternate:v1')!
  entries.set('/app/speech/v1/a', new ArrayBuffer(1))
  const slow = new AbortController()
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  fetchFile.mockClear()
  fetchFile.mockImplementationOnce(async () => { await pause; return new Response('a') })
  const pending = speech.install(slow.signal, n => { if (n === 2) slow.abort() })
  await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledOnce())
  await install()
  expect(await speech.isReady()).toBe(true)
  release()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(await speech.isReady()).toBe(true)
  expect([...entries.keys()].sort()).toEqual(['a', 'b', 'ready'].map(name => '/app/speech/v1/' + name))
})
