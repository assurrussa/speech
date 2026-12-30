export interface SpeechOptions {
  /** Model directory, without the model version. */
  baseURL: string
  /** App-owned Cache Storage namespace, e.g. "diary-speech:". */
  cachePrefix: string
}

export interface ModelPackage {
  id: string
  version: string
  languages: string[]
  files: { name: string; size: number; sha256: string }[]
}

export type Resources = Record<string, ArrayBuffer>
export interface SpeechSession {
  // Only for streaming drivers. A file-only session receives no live frames.
  push(mono: Float32Array, sampleRate: number): void
  // A file-only driver requires the complete, non-empty recording. A streaming
  // driver may use it for catch-up. Decoded input is mono PCM at 16 kHz.
  finish(recording?: Blob | Float32Array): Promise<string>
  cancel(): void
}

export interface SpeechDriver {
  model: ModelPackage
  streaming: boolean
  offline: boolean
  supported(): boolean
  open(resources: Resources, language: string, partial: (text: string) => void,
    signal: AbortSignal, onError?: (error: Error) => void): Promise<SpeechSession>
}

export interface SpeechRequest {
  language: string
  onPartial?: (text: string) => void
  /** Fatal background failure during capture. Start and finish reject directly. */
  onError?: (error: Error) => void
  signal: AbortSignal
}
