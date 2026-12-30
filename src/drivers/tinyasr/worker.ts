// Adapted from TinyASR's web example (Apache-2.0, see assets/licenses).
// Each worker owns exactly one WASM instance. No shared memory or remote URLs.
import { Transcript, type Word } from './transcript.js'
import type { Resources } from '../../core/contract.js'

type API = { memory: WebAssembly.Memory } & Record<`tinyasr_${string}`, (...args: number[]) => number>
let api: API
let model: number
let session: number
let language: number
const transcript = new Transcript()

function put(bytes: Uint8Array) {
  const offset = api.tinyasr_alloc(bytes.length)
  new Uint8Array(api.memory.buffer, offset, bytes.length).set(bytes)
  return offset
}

function str(offset: number) {
  if (!offset) throw new Error('Empty WASM result')
  const bytes = new Uint8Array(api.memory.buffer)
  return new TextDecoder().decode(bytes.subarray(offset, bytes.indexOf(0, offset)))
}

async function unpack(input: ArrayBuffer) {
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

// Speech starting on the first frame can lose its first words during voice
// detection. Feed 320 ms of silence to the decoder once, without delaying
// the microphone or changing the saved audio.
function primeDetector(handle: number, push: API['tinyasr_session_push']) {
  const samples = 5120
  const silence = new Uint8Array(samples * Float32Array.BYTES_PER_ELEMENT)
  const ptr = put(silence)
  push(handle, ptr, samples)
  api.tinyasr_dealloc(ptr, silence.byteLength)
}

async function init(files: Resources, lang: string) {
  const { instance } = await WebAssembly.instantiate(files['tinyasr.wasm'], { env: { now: () => performance.now() / 1000 } })
  api = instance.exports as API
  const weights = await unpack(files['en-ru-uk.tzf.gz'])
  const vad = await unpack(files['silero_vad.onnx.gz'])
  const a = put(weights), v = put(vad), error = api.tinyasr_alloc(512)
  model = api.tinyasr_load(a, weights.length, v, vad.length, error, 512)
  if (!model) throw new Error(str(error))
  api.tinyasr_dealloc(a, weights.length)
  api.tinyasr_dealloc(v, vad.length)
  language = put(new TextEncoder().encode(lang + '\0'))
  session = api.tinyasr_session_new(model, language, api.tinyasr_clock(), 1, 0, error, 512)
  if (!session) throw new Error(str(error))
  api.tinyasr_dealloc(error, 512)
  primeDetector(session, api.tinyasr_session_push)
}

// File decoding drains bounded blocks instead of letting an overloaded live
// session build an unbounded queue of audio or partial decoding requests.
function decodeFile(pcm: Float32Array) {
  const error = api.tinyasr_alloc(512)
  const file = api.tinyasr_file_new(model, language, 1, error, 512)
  if (!file) throw new Error(str(error))
  primeDetector(file, api.tinyasr_file_push)
  transcript.reset()
  function drain() {
    for (let result; (result = api.tinyasr_file_next(file));) transcript.consume([{ type: 'commit', words: JSON.parse(str(result)) as Word[] }])
  }
  for (let i = 0; i < pcm.length; i += 80000) {
    const part = pcm.subarray(i, i + 80000)
    const ptr = put(new Uint8Array(part.buffer, part.byteOffset, part.byteLength))
    api.tinyasr_file_push(file, ptr, part.length)
    api.tinyasr_dealloc(ptr, part.byteLength)
    drain()
  }
  api.tinyasr_file_finish(file)
  drain()
  api.tinyasr_file_free(file)
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      await init(data.files, data.language)
      self.postMessage({ type: 'ready' })
    } else if (data.type === 'push') {
      const pcm: Float32Array = data.pcm
      const ptr = put(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))
      transcript.consume(JSON.parse(str(api.tinyasr_session_push(session, ptr, pcm.length))))
      api.tinyasr_dealloc(ptr, pcm.byteLength)
      self.postMessage({ type: 'partial', text: transcript.text(), length: pcm.length })
    } else if (data.type === 'finish') {
      if (!data.file) transcript.consume(JSON.parse(str(api.tinyasr_session_finish(session))))
      api.tinyasr_session_free(session)
      if (data.file) decodeFile(data.file)
      self.postMessage({ type: 'final', text: transcript.text() })
    }
  } catch {
    self.postMessage({ type: 'error' })
  }
}
