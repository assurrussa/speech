import { createSpeech, type SpeechDriver, type SpeechSession } from '@gratiflow/speech'
import { startCapture } from '@gratiflow/speech/capture'
import { tinyASR } from '@gratiflow/speech/tinyasr'

const options = { baseURL: '/nested/demo/models/', cachePrefix: 'demo-speech:' }
const speech = createSpeech(tinyASR, options)
const request = () => ({ language: 'ru', signal: new AbortController().signal })

async function install() {
  if (!speech.supported() || await speech.isReady()) throw new Error('Expected supported, uninstalled model')
  let last = 0
  await speech.install(request().signal, bytes => {
    if (bytes < last || bytes > speech.capabilities.size) throw new Error('Invalid progress')
    last = bytes
  })
  return last
}

function fileDriver(receive: (recording: Blob) => Promise<string>, injectPush = false) {
  const driver: SpeechDriver = {
    model: { id: 'test', version: 'v1', languages: ['ru'], files: [] },
    streaming: false, offline: true, supported: () => true,
    async open() {
      return {
        push() { throw new Error('Unexpected push on file-only driver') },
        async finish(this: SpeechSession, recording) {
          if (injectPush) this.push(new Float32Array(1), 16000)
          if (!(recording instanceof Blob) || !recording.size) throw new Error('Missing recording')
          return receive(recording)
        },
        cancel() {}
      }
    }
  }
  return createSpeech(driver, { ...options, cachePrefix: 'other-speech:' })
}

async function fileOnly(injectPush = false) {
  let count = 0
  const other = fileDriver(async recording => {
    count++
    return recording.text()
  }, injectPush)
  await other.install(request().signal, () => {})
  const a = await other.transcribe(new Blob(['one']), request())
  const b = await other.transcribe(new Blob(['two']), request())
  await other.remove()
  return { a, b, count, removed: !await other.hasStoredModels(), ready: await speech.isReady() }
}

async function live(duration: number) {
  let frames = 0
  const capture = await startCapture(speech, { ...request(), onPartial: () => frames++ })
  await new Promise(resolve => setTimeout(resolve, duration))
  const { audio, text } = await capture.stop()
  return { text, bytes: audio.blob.size, frames, incomplete: !!audio.incompleteStream }
}

Object.assign(window, {
  install, fileOnly, live,
  async compare(wav: string) {
    const audio = new Blob([Uint8Array.from(atob(wav), char => char.charCodeAt(0))], { type: 'audio/wav' })
    const probe = fileDriver(async blob => {
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    })
    await probe.install(request().signal, () => {})
    const test = await probe.transcribe(audio, request())
    await probe.remove()
    if (!await speech.isReady()) throw new Error('TinyASR cache removed')
    const start = performance.now()
    const tinyasr = await speech.transcribe(audio, request())
    return { test, tinyasr, ms: Math.round(performance.now() - start) }
  },
  ready: speech.isReady,
  async file(wav: string) {
    const bytes = Uint8Array.from(atob(wav), char => char.charCodeAt(0))
    return speech.transcribe(new Blob([bytes], { type: 'audio/wav' }), request())
  }
})
