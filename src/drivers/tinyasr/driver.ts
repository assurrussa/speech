import model from '../../../assets/manifest.json' with { type: 'json' }
import type { SpeechDriver, SpeechSession } from '../../core/contract.js'
import { decodeRecording } from '../../browser/decode.js'

// Input frames are contiguous. Carry the fractional resampling phase across
// frame boundaries, including for 44.1 kHz microphones.
function resampler() {
  let phase = 0, sum = 0, count = 0
  return (input: Float32Array, rate: number) => {
    if (rate === 16000) return input
    if (!Number.isFinite(rate) || rate < 8000 || rate > 384000) throw new Error('Неверная частота записи.')
    const result = new Float32Array(Math.ceil(input.length * 16000 / rate) + 1)
    let offset = 0
    for (const sample of input) {
      sum += sample
      count++
      phase += 16000
      while (phase >= rate) {
        result[offset++] = count ? sum / count : sample
        phase -= rate
        sum = count = 0
      }
    }
    return result.slice(0, offset)
  }
}

export const tinyASR: SpeechDriver = {
  model, streaming: true, offline: true,
  supported: () => typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' &&
    typeof DecompressionStream !== 'undefined' && typeof AudioWorkletNode !== 'undefined',
  open(files, language, partial, signal, onError) {
    return new Promise<SpeechSession>((resolve, reject) => {
      signal.throwIfAborted()
      const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
      const resample = resampler()
      let opened = false
      let backlog = 0
      let catchUp = false
      let error: Error | undefined
      let final: ((text: string) => void) | undefined
      let fail: ((reason: Error) => void) | undefined
      let timer = setTimeout(() => stop(), 30000)

      function stop(reason = new Error('Ошибка распознавания на устройстве.')) {
        if (error) return
        error = reason
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        worker.terminate()
        reject(reason)
        fail?.(reason)
        if (opened && !final && reason.name !== 'AbortError') onError?.(reason)
      }
      function abort() { stop(new DOMException('Отменено', 'AbortError')) }
      signal.addEventListener('abort', abort, { once: true })
      worker.onerror = () => stop()
      worker.onmessageerror = () => stop()
      worker.onmessage = ({ data }) => {
        if (error) return
        if (data.type === 'ready') {
          clearTimeout(timer)
          opened = true
          resolve({
            push(input, rate) {
              if (error || catchUp) return
              const pcm = resample(input, rate)
              backlog += pcm.length
              if (backlog > 32000) catchUp = true
              if (!catchUp) worker.postMessage({ type: 'push', pcm })
            },
            async finish(recording) {
              if (error) throw error
              // Keep at most two seconds queued. If the worker fell behind,
              // decode the saved Blob once, only after capture has stopped.
              let file: Float32Array | undefined
              if (catchUp) {
                if (!recording) throw new Error('Для завершения нужна полная запись.')
                file = recording instanceof Blob ? await decodeRecording(recording, signal) : recording
                if (error) throw error
              }
              return new Promise<string>((done, failed) => {
                final = done
                fail = failed
                timer = setTimeout(() => stop(), catchUp ? 120000 : 30000)
                worker.postMessage({ type: 'finish', file }, file ? [file.buffer] : [])
              })
            },
            cancel: abort
          })
        } else if (data.type === 'partial') {
          backlog -= data.length
          partial(data.text)
        } else if (data.type === 'final') final?.(data.text)
        else stop()
      }
      try {
        worker.postMessage({ type: 'start', files, language }, Object.values(files))
      } catch (reason) {
        stop(reason instanceof Error ? reason : undefined)
      }
    })
  }
}
