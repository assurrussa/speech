// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { tinyASR } from '../../src/drivers/tinyasr/driver.js'

afterEach(() => { vi.unstubAllGlobals() })

it.each(['live', 'file', 'abort'])('bounds a slow worker and transfers the complete recording once (%s)', async mode => {
  const sent: { type: string; file?: Float32Array }[] = []
  class SlowWorker {
    onmessage?: (event: {data: unknown}) => void
    terminate = vi.fn()
    postMessage(data: { type: string; file?: Float32Array }, transfer: Transferable[]) {
      sent.push(structuredClone(data, { transfer }))
      if (data.type === 'start') this.onmessage?.({ data: { type: 'ready' } })
      if (data.type === 'finish') this.onmessage?.({ data: { type: 'final', text: 'Полный текст' } })
    }
  }
  vi.stubGlobal('Worker', SlowWorker)
  const samples = new Float32Array(64000)
  samples[63999] = 0.5
  const decode = vi.fn(async () => ({ getChannelData: () => samples }))
  vi.stubGlobal('OfflineAudioContext', class { decodeAudioData = decode })
  const control = new AbortController()
  const session = await tinyASR.open({}, 'ru', vi.fn(), control.signal)
  if (mode === 'file') session.push(samples, 16000)
  else for (let i = 0; i < 40; ++i) session.push(new Float32Array(1600), 16000)
  expect(sent.filter(m => m.type === 'push')).toHaveLength(mode === 'file' ? 0 : 20)
  expect(decode).not.toHaveBeenCalled()
  const result = session.finish(mode === 'file' ? samples : new Blob(['recording']))
  if (mode === 'abort') {
    control.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(sent.some(m => m.type === 'finish')).toBe(false)
    return
  }
  await expect(result).resolves.toBe('Полный текст')
  expect(decode).toHaveBeenCalledTimes(mode === 'file' ? 0 : 1)
  expect(samples.byteLength).toBe(0)
  expect(sent.at(-1)?.file?.[63999]).toBe(0.5)
  session.cancel()
})

it('terminates immediately when posting initialization data throws', async () => {
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class {
    terminate = terminate
    postMessage() { throw new Error('transfer failed') }
  })
  const control = new AbortController()
  await expect(tinyASR.open({}, 'ru', vi.fn(), control.signal)).rejects.toThrow('transfer failed')
  expect(terminate).toHaveBeenCalledOnce()
  control.abort()
  expect(terminate).toHaveBeenCalledOnce()
})
