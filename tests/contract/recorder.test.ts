import { afterEach, expect, it, vi } from 'vitest'
import { VoiceRecorder } from '../../src/capture.js'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('releases a microphone granted after cancellation without starting the recorder', async () => {
  const stop = vi.fn(), start = vi.fn()
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }))
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', class { start = start })
  const controller = new AbortController()
  const recorder = new VoiceRecorder()
  const pending = recorder.start(undefined, controller.signal)
  expect(getUserMedia).toHaveBeenCalledOnce()
  // Cancel while the permission request is still awaiting its result.
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(stop).toHaveBeenCalledOnce()
  recorder.cancel()
  expect(stop).toHaveBeenCalledOnce()
  expect(start).not.toHaveBeenCalled()
})

it.each(['resume', 'worklet'])('immediately closes the microphone when aborted during %s', async stage => {
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  const stop = vi.fn(), close = vi.fn(async () => {})
  const resume = vi.fn(async () => { if (stage === 'resume') await pause })
  const addModule = vi.fn(async () => { if (stage === 'worklet') await pause })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  vi.stubGlobal('AudioContext', class { resume = resume; close = close; audioWorklet = { addModule } })
  const begin = vi.fn()
  vi.stubGlobal('MediaRecorder', class { start = begin })
  const controller = new AbortController()
  const pending = new VoiceRecorder().start(vi.fn(), controller.signal)
  await vi.waitFor(() => expect(stage === 'resume' ? resume : addModule).toHaveBeenCalledOnce())
  controller.abort()
  expect(stop).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  release()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(begin).not.toHaveBeenCalled()
  expect(stop).toHaveBeenCalledOnce()
})

it('closes the stream if the recorder has already stopped', async () => {
  const stop = vi.fn()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  vi.stubGlobal('MediaRecorder', class {
    start() {}
    stop() { throw new Error('inactive') }
  })
  const recorder = new VoiceRecorder()
  await recorder.start()
  await expect(recorder.stop()).rejects.toThrow('inactive')
  expect(stop).toHaveBeenCalledOnce()
})

it.each(['ack', 'timeout', 'cancel', 'processor error', 'before stop'])('keeps the file after the worklet receives %s', async mode => {
  vi.useFakeTimers()
  const stop = vi.fn()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  vi.stubGlobal('AudioContext', class {
    async resume() {}
    async close() {}
    audioWorklet = { async addModule() {} }
    createMediaStreamSource() { return { connect() {} } }
  })
  let fail!: () => void
  const port = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
  vi.stubGlobal('AudioWorkletNode', class {
    onprocessorerror!: () => void
    constructor() { fail = () => this.onprocessorerror() }
    port = port
    connect() {}
    disconnect() {}
  })
  vi.stubGlobal('MediaRecorder', class {
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    start() { this.ondataavailable({ data: new Blob(['existing-']) }) }
    stop() {
      this.ondataavailable({ data: new Blob(['tail']) })
      this.onstop()
    }
  })
  const recorder = new VoiceRecorder()
  await recorder.start(vi.fn())
  const controller = new AbortController()
  if (mode === 'before stop') {
    fail()
    expect(stop).not.toHaveBeenCalled()
  }
  const result = recorder.stop(controller.signal)
  if (mode === 'before stop') expect(port.postMessage).not.toHaveBeenCalled()
  else expect(port.postMessage).toHaveBeenCalledWith('flush')
  if (mode === 'cancel') {
    controller.abort()
    expect(stop).toHaveBeenCalledOnce()
    expect(port.close).toHaveBeenCalledOnce()
  } else if (mode === 'ack') port.onmessage({ data: null })
  else if (mode === 'processor error') fail()
  else await vi.advanceTimersByTimeAsync(1000)
  const audio = await result
  expect(!!audio.incompleteStream).toBe(mode !== 'ack')
  expect(await audio.blob.text()).toBe('existing-tail')
  expect(port.close).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('releases the microphone before a delayed onstop while retaining the last chunks of a closing list', async () => {
  const stop = vi.fn()
  let flush!: () => void
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  vi.stubGlobal('MediaRecorder', class {
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    start() { this.ondataavailable({ data: new Blob(['one']) }) }
    stop() {
      flush = () => {
        this.ondataavailable({ data: new Blob(['two']) })
        this.onstop()
      }
    }
  })
  const recorder = new VoiceRecorder()
  const controller = new AbortController()
  await recorder.start()
  const result = recorder.stop(controller.signal)
  controller.abort()
  expect(stop).toHaveBeenCalledOnce()
  flush()
  expect((await result).blob.size).toBe(6)
  expect(stop).toHaveBeenCalledOnce()
})

it('cancels a pending permission request and ignores its late stream after reuse', async () => {
  const recorder = new VoiceRecorder()
  let grant!: (stream: unknown) => void
  const old = vi.fn(), current = vi.fn()
  const getUserMedia = vi.fn().mockReturnValueOnce(new Promise(resolve => { grant = resolve }))
    .mockResolvedValueOnce({ getTracks: () => [{ stop: current }] })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', class { start() {} })
  const pending = recorder.start()
  await expect(recorder.start()).rejects.toThrow('уже активна')
  recorder.cancel()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await recorder.start()
  grant({ getTracks: () => [{ stop: old }] })
  await Promise.resolve()
  expect(old).toHaveBeenCalledOnce()
  expect(current).not.toHaveBeenCalled()
  recorder.cancel()
  expect(current).toHaveBeenCalledOnce()
})

it('rejects repeated stop without stealing the pending stop and settles on explicit cancellation', async () => {
  const stop = vi.fn()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
  vi.stubGlobal('MediaRecorder', class { start() {} stop() {} })
  const recorder = new VoiceRecorder()
  await recorder.start()
  const pending = recorder.stop()
  await expect(recorder.stop()).rejects.toThrow('не активна')
  recorder.cancel()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(stop).toHaveBeenCalledOnce()
})
