export { createSpeech } from './core/session.js'
export type { ModelPackage, Resources, SpeechDriver, SpeechOptions, SpeechRequest, SpeechSession } from './core/contract.js'
export type Speech = ReturnType<typeof import('./core/session.js').createSpeech>
