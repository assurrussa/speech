export async function decodeRecording(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted()
  const context = new OfflineAudioContext(1, 1, 16000)
  // Web Audio has no cancellation method for decodeAudioData. Detach the
  // caller immediately and ignore a late result without starting a session.
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const data = await Promise.race([blob.arrayBuffer(), cancelled])
    signal.throwIfAborted()
    const decoded = await Promise.race([context.decodeAudioData(data), cancelled])
    signal.throwIfAborted()
    return decoded.getChannelData(0)
  } finally { signal.removeEventListener('abort', abort) }
}
