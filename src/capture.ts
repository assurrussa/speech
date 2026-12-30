import type { Speech, SpeechRequest } from './index.js'
import { VoiceRecorder, type RecordedAudio } from './browser/capture/recorder.js'

export { VoiceRecorder, formatDuration, pickSupportedAudioMime } from './browser/capture/recorder.js'
export type { RecordedAudio }

/** Open only from a separate recording action after installation. */
export async function startCapture(speech: Speech, request: SpeechRequest) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const options = { ...request, signal, onError: fail }
  const recorder = new VoiceRecorder(fail)
  function fail(error: Error) {
    if (signal.aborted) return
    close(error)
    request.onError?.(error)
  }
  let stopping = false
  function cancel() { close() }
  function close(reason?: Error) {
    request.signal.removeEventListener('abort', cancel)
    lifetime.abort(reason)
    recorder.cancel()
  }
  request.signal.throwIfAborted()
  request.signal.addEventListener('abort', cancel, { once: true })
  try {
    const session = await speech.start(options)
    await recorder.start(speech.capabilities.streaming ? session.push : undefined, signal)
    signal.throwIfAborted()
    return {
      cancel,
      async stop() {
        signal.throwIfAborted()
        if (stopping) throw new Error('Запись уже завершается.')
        stopping = true
        try {
          const audio = await recorder.stop(signal)
          signal.throwIfAborted()
          let text: string
          if (audio.incompleteStream) {
            // A live prefix cannot substitute for the complete recording.
            session.cancel()
            text = await speech.transcribe(audio.blob, options)
          } else {
            text = await session.finish(audio.blob)
          }
          signal.throwIfAborted()
          return { audio, text }
        } finally { close() }
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    close()
    throw error
  }
}
