import type { SpeechDriver, SpeechOptions, SpeechRequest, SpeechSession } from './contract.js'
import { hasStoredModels, installModel, modelLocation, readModel, removeModels } from '../browser/models.js'
import { decodeRecording } from '../browser/decode.js'

export function createSpeech(driver: SpeechDriver, options: SpeechOptions) {
  const { model, streaming } = driver
  const location = modelLocation(model, options)
  const capabilities = {
    id: model.id, version: model.version, languages: model.languages,
    streaming, offline: driver.offline,
    size: model.files.reduce((sum, file) => sum + file.size, 0)
  }
  const supported = () => !!(globalThis.caches && globalThis.crypto?.subtle && driver.supported())
  async function isReady() {
    if (!supported()) return false
    try { await readModel(location); return true } catch { return false }
  }
  async function install(signal: AbortSignal, progress: (bytes: number) => void) {
    if (!supported()) throw new Error('Этот браузер не поддерживает локальное распознавание.')
    if (await isReady()) return
    await installModel(location, signal, progress, async files => {
      const session = await driver.open(files, model.languages[0], () => {}, signal)
      session.cancel()
    })
  }
  async function start({ language, signal, onPartial, onError }: SpeechRequest): Promise<SpeechSession> {
    signal.throwIfAborted()
    if (!model.languages.includes(language)) throw new Error('Язык недоступен для этой модели.')
    const files = await readModel(location)
    signal.throwIfAborted()
    let active = true
    let cancelled = false
    let abortFinish: (() => void) | undefined
    const engine = await driver.open(files, language, text => {
      if (active && !signal.aborted) onPartial?.(text)
    }, signal, error => {
      if (active && !signal.aborted) onError?.(error)
    })
    function cancel() {
      if (cancelled) return
      cancelled = true
      active = false
      signal.removeEventListener('abort', cancel)
      abortFinish?.()
      engine.cancel()
    }
    if (signal.aborted) { cancel(); signal.throwIfAborted() }
    signal.addEventListener('abort', cancel, { once: true })
    return {
      push(mono, rate) { if (active && streaming) engine.push(mono, rate) },
      async finish(recording) {
        if (!active) throw new Error('Сеанс уже завершён.')
        active = false
        try {
          if (!streaming && !(recording instanceof Blob ? recording.size : recording?.length)) {
            throw new Error('Для завершения нужна непустая запись.')
          }
          // A stopped driver can leave its own promise pending indefinitely.
          const result = await new Promise<string | void>((resolve, reject) => {
            abortFinish = () => resolve()
            engine.finish(recording).then(resolve, reject)
          }).then(text => ({ text }), (error: unknown) => ({ error }))
          // Check cancellation before using either a result or a driver error.
          if (cancelled || signal.aborted) throw new DOMException('Отменено', 'AbortError')
          if ('error' in result) throw result.error
          const text = result.text?.trim()
          if (!text) throw new Error('Не удалось разобрать речь.')
          return text
        } finally {
          abortFinish = undefined
          cancel()
        }
      },
      cancel
    }
  }
  async function transcribe(blob: Blob, request: SpeechRequest) {
    request.signal.throwIfAborted()
    if (!streaming) {
      const session = await start(request)
      return session.finish(blob)
    }
    const pcm = await decodeRecording(blob, request.signal)
    const session = await start(request)
    try {
      session.push(pcm, 16000)
      return await session.finish(pcm)
    } finally { session.cancel() }
  }
  return {
    capabilities, supported, isReady, install, start, transcribe,
    hasStoredModels: () => hasStoredModels(location),
    remove: () => removeModels(location)
  }
}
