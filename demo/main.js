import { createSpeech } from '@gratiflow/speech'
import { startCapture } from '@gratiflow/speech/capture'
import { tinyASR } from '@gratiflow/speech/tinyasr'

const speech = createSpeech(tinyASR, {
  baseURL: new URL('./models/', document.baseURI).href,
  cachePrefix: 'gratiflow-demo:'
})
const el = selector => document.querySelector(selector)
const language = el('#language')
const transcript = el('#transcript')
const progress = el('progress')
const status = el('#status')
const size = speech.capabilities.size
progress.max = size
el('#install').textContent = 'Установить модель · ' + Math.ceil(size / 1e6) + ' МБ'

let active
let initialized = false
let ready = false
let saved = ''

function render(message, failed = false) {
  status.textContent = message
  status.toggleAttribute('data-error', failed)
  el('#install').hidden = ready || !!active
  el('#install').disabled = !speech.supported()
  el('#record').hidden = !ready || !!active
  el('#cancel').hidden = !active
  el('#stop').hidden = !active?.capture || active.stopping
  el('#clear').disabled = !!active || !saved
  language.disabled = !!active
  progress.hidden = !active?.installing
}

async function check(message) {
  const request = new AbortController()
  active = request
  if (!speech.supported()) {
    active = null
    render('Для распознавания нужен современный браузер и HTTPS или localhost.', true)
    return
  }
  const installed = await speech.isReady()
  if (active !== request) return
  ready = installed
  active = null
  render(message || (ready ? 'Модель готова. Можно записывать без сети.' :
    'Сначала установите модель. Микрофон включится только при записи.'), !!message)
}

function fail(request, error) {
  if (active !== request) return
  request.abort()
  transcript.value = saved
  void check(error.name === 'NotAllowedError' ? 'Разрешите доступ к микрофону и повторите запись.' :
    error.message || 'Не удалось распознать речь. Попробуйте ещё раз.')
}

el('#install').onclick = async () => {
  if (!initialized || active || ready) return
  const request = active = new AbortController()
  request.installing = true
  progress.value = 0
  render('Загружаем и проверяем модель…')
  try {
    await speech.install(request.signal, bytes => {
      if (active === request) progress.value = bytes
    })
    if (active !== request) return
    active = null
    ready = true
    render('Модель готова. Разрешите доступ к микрофону при первой записи.')
  } catch (error) { fail(request, error) }
}

function show(text) {
  transcript.value = [saved, text.trim()].filter(Boolean).join('\n')
  transcript.scrollTop = transcript.scrollHeight
}

el('#record').onclick = async () => {
  if (active || !ready) return
  const request = active = new AbortController()
  render('Включаем микрофон…')
  try {
    const capture = await startCapture(speech, {
      signal: request.signal, language: language.value,
      onPartial(text) { if (active === request) show(text) },
      onError(error) { fail(request, error) }
    })
    if (active !== request) return capture.cancel()
    request.capture = capture
    render('Идёт запись. Говорите в обычном темпе.')
  } catch (error) { fail(request, error) }
}

el('#stop').onclick = async () => {
  const request = active
  if (!request?.capture || request.stopping) return
  request.stopping = true
  render('Распознаём речь…')
  try {
    const { text } = await request.capture.stop()
    if (active !== request) return
    show(text)
    saved = transcript.value
    active = null
    render(text.trim() ? 'Готово. Следующая запись добавится с новой строки.' : 'Речь не обнаружена.')
  } catch (error) { fail(request, error) }
}

function cancel() {
  if (!active || !initialized) return
  const request = active
  active = null
  request.abort()
  transcript.value = saved
  render('Отменено.')
}

el('#clear').onclick = () => {
  if (!active) {
    saved = transcript.value = ''
    render('Текст удалён.')
  }
}
el('#cancel').onclick = cancel
window.addEventListener('keydown', event => { if (event.key === 'Escape') cancel() })
window.addEventListener('pagehide', cancel)
window.addEventListener('pageshow', event => { if (event.persisted && initialized) void check() })

async function init() {
  if (!speech.supported() || !navigator.serviceWorker) {
    status.textContent = 'Для демо нужны локальное распознавание и Service Worker.'
    return
  }
  const registration = await navigator.serviceWorker.register('./sw.js')
  // Existing tabs use the active shell until the last one closes.
  const worker = registration.active || registration.installing || registration.waiting
  if (!worker) throw new Error('Нет Service Worker')
  await new Promise((resolve, reject) => {
    const changed = () => {
      if (worker.state === 'activated') resolve()
      else if (worker.state === 'redundant') reject(new Error('Ошибка установки'))
      else worker.addEventListener('statechange', changed, { once: true })
    }
    changed()
  })
  initialized = true
  await check()
}
init().catch(() => {
  status.textContent = 'Не удалось подготовить демо для работы без сети. Обновите страницу.'
  status.toggleAttribute('data-error', true)
})
