export interface RecordedAudio {
  blob: Blob
  mimeType: string
  durationMs: number
  incompleteStream?: boolean
}

const MIME_CANDIDATES = [
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus'
]

export function pickSupportedAudioMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/mp4'
  }
  for (const candidate of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate
    }
  }
  return ''
}

export function formatDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

export class VoiceRecorder {
  private stream: MediaStream | null = null
  private recorder: MediaRecorder | null = null
  private chunks: BlobPart[] = []
  private startedAt = 0
  private mimeType = ''

  private context?: AudioContext
  private node?: AudioWorkletNode
  private interrupted = false
  private flushing?: (complete: boolean) => void

  private owner?: AbortController
  private detach?: () => void
  private rejectStop?: (reason: unknown) => void

  constructor(private readonly onError?: (error: Error) => void) {}

  async start(push?: (mono: Float32Array, sampleRate: number) => void, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.owner) throw new Error('Запись уже активна')
    if (!globalThis.navigator?.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('Запись голоса не поддерживается этим браузером')
    }
    this.interrupted = false
    const owner = this.owner = new AbortController()
    const abort = () => this.cancel()
    this.detach = () => signal?.removeEventListener('abort', abort)
    signal?.addEventListener('abort', abort, { once: true })
    // Permission and suspended Web Audio operations may outlive this screen.
    const cancelled = new Promise<never>((_, reject) => {
      owner.signal.addEventListener('abort', () => reject(owner.signal.reason), { once: true })
    })
    try {
      const permission = navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
        if (owner.signal.aborted) stream.getTracks().forEach(track => track.stop())
        else this.stream = stream
        return stream
      })
      const stream = await Promise.race([permission, cancelled])
      owner.signal.throwIfAborted()
      if (push) {
        const context = this.context = new AudioContext()
        await Promise.race([context.resume(), cancelled])
        owner.signal.throwIfAborted()
        const url = new URL('./pcm.worklet.js?no-inline', import.meta.url)
        await Promise.race([context.audioWorklet.addModule(url.href), cancelled])
        owner.signal.throwIfAborted()
        const node = this.node = new AudioWorkletNode(context, 'mono-input')
        node.port.onmessage = ({ data }) => {
          if (this.owner !== owner || this.interrupted) return
          if (data === null) this.flushing?.(true)
          else if (!signal?.aborted) {
            try { push(data, context.sampleRate) } catch (error) { this.fail(error) }
          }
        }
        node.onprocessorerror = () => {
          if (this.owner !== owner) return
          // The independent MediaRecorder can still supply the entire file.
          this.interrupted = true
          this.flushing?.(false)
        }
        context.createMediaStreamSource(stream).connect(node)
        node.connect(context.destination) // The processor writes only silence to the output.
      }
      this.begin(stream)
    } catch (error) {
      if (this.owner === owner) this.cleanup()
      throw error
    }
  }

  private fail(reason: unknown) {
    const error = reason instanceof Error ? reason : new Error('Ошибка аудиозаписи')
    this.rejectStop?.(error)
    this.cleanup()
    this.onError?.(error)
  }

  private begin(stream: MediaStream) {
    this.mimeType = pickSupportedAudioMime()
    this.chunks = []
    this.recorder = this.mimeType
      ? new MediaRecorder(stream, { mimeType: this.mimeType })
      : new MediaRecorder(stream)
    this.recorder.onerror = () => this.fail(new Error('Ошибка аудиозаписи'))
    this.recorder.onstop = () => this.fail(new Error('Запись прервана'))
    this.recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data)
      }
    }
    this.startedAt = Date.now()
    this.recorder.start(250)
  }

  async stop(signal?: AbortSignal): Promise<RecordedAudio> {
    const rec = this.recorder
    if (!rec || this.rejectStop) {
      throw new Error('Запись не активна')
    }
    this.detach?.()
    const durationMs = Math.max(300, Date.now() - this.startedAt)
    // Closing a list can still save the last MediaRecorder chunks. Release
    // the mic on lock/cancel without discarding that independently encoded file.
    const release = () => this.releaseInput()
    signal?.addEventListener('abort', release, { once: true })
    return new Promise<RecordedAudio>((resolve, reject) => {
      this.rejectStop = reject
      const node = this.node
      const flushed = node && new Promise<boolean>(done => {
        if (this.interrupted) { done(false); return }
        const timeout = setTimeout(() => done(false), 1000)
        this.flushing = complete => { clearTimeout(timeout); done(complete) }
        try { node.port.postMessage('flush') } catch { this.flushing(false) }
      })
      rec.onstop = async () => {
        const incompleteStream = flushed && !await flushed
        if (this.recorder !== rec) return
        const effectiveMime = this.mimeType || rec.mimeType || 'audio/mp4'
        const blob = new Blob(this.chunks, { type: effectiveMime })
        this.cleanup()
        resolve({ blob, mimeType: effectiveMime, durationMs, ...(incompleteStream && { incompleteStream }) })
      }
      rec.onerror = () => {
        this.cleanup()
        reject(new Error('Ошибка завершения аудиозаписи'))
      }
      try {
        rec.stop()
        if (signal?.aborted) release()
      } catch (error) {
        this.cleanup()
        reject(error)
      }
    }).finally(() => signal?.removeEventListener('abort', release))
  }

  cancel(): void {
    this.rejectStop?.(new DOMException('Отменено', 'AbortError'))
    this.owner?.abort()
    this.cleanup()
  }

  private cleanup(): void {
    this.detach?.()
    this.detach = undefined
    this.owner = undefined
    const recorder = this.recorder
    this.recorder = null
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null
      if (!this.rejectStop && recorder.state === 'recording') {
        try { recorder.stop() } catch { /* release the physical tracks below */ }
      }
    }
    this.rejectStop = undefined
    this.chunks = []
    this.releaseInput()
  }

  private releaseInput(): void {
    this.flushing?.(false)
    this.flushing = undefined
    if (this.node) {
      this.node.port.onmessage = null
      this.node.onprocessorerror = null
      this.node.port.close()
    }
    this.node?.disconnect()
    this.node = undefined
    void this.context?.close().catch(() => undefined)
    this.context = undefined
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop()
      }
      this.stream = null
    }
  }
}
