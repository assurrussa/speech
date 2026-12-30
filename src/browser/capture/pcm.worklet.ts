declare class AudioWorkletProcessor { port: MessagePort }
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void
declare const sampleRate: number

class MonoInput extends AudioWorkletProcessor {
  private frame = new Float32Array(Math.round(sampleRate / 10))
  private length = 0
  private done = false
  constructor() {
    super()
    this.port.onmessage = () => {
      this.done = true
      this.emit()
      this.port.postMessage(null)
    }
  }
  private emit() {
    if (!this.length) return
    const frame = this.frame.slice(0, this.length)
    this.port.postMessage(frame, [frame.buffer])
    this.length = 0
  }
  process(inputs: Float32Array[][]) {
    if (this.done) return false
    const channels = inputs[0]
    for (let i = 0; i < (channels[0]?.length ?? 0); i++) {
      let sum = 0
      for (const channel of channels) sum += channel[i]
      this.frame[this.length++] = sum / channels.length
      if (this.length === this.frame.length) this.emit()
    }
    return true
  }
}
registerProcessor('mono-input', MonoInput)
