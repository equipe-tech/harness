import { Context, Effect, Layer } from 'effect'
import { constUndefined } from 'effect/Function'

export type SpeechVoice = {
  readonly id: string
  readonly name: string
  readonly language: string
  readonly local: boolean
  readonly standard: boolean
}

type PieceEvents = {
  readonly started: () => void
  readonly word: (index: number) => void
  readonly done: () => void
  readonly failed: () => void
}

export type SpeechEngine = {
  readonly voices: () => ReadonlyArray<SpeechVoice>
  readonly watchVoices: (changed: () => void) => () => void
  readonly languages: () => ReadonlyArray<string>
  readonly speak: (
    piece: { readonly text: string; readonly voice: string; readonly speed: number },
    events: PieceEvents,
  ) => void
  readonly pause: () => void
  readonly resume: () => void
  readonly cancel: () => void
  readonly idle: () => boolean
  readonly pausesByCancelling: boolean
}

export const DeviceSpeech = Context.Reference<SpeechEngine | undefined>('web/DeviceSpeech', {
  defaultValue: constUndefined,
})

export const deviceSpeechLayer = (create: () => SpeechEngine | undefined) =>
  Layer.effect(
    DeviceSpeech,
    Effect.acquireRelease(Effect.sync(create), (engine) => Effect.sync(() => engine?.cancel())),
  )

const appleRate = (speed: number) => (speed > 1 ? 1 + (Math.min(speed, 4) - 1) / 3 : speed)

const isAppleWebKit = (userAgent: string) =>
  /AppleWebKit\//iu.test(userAgent) &&
  !/Chrome\/|Chromium\/|Edg\/|OPR\/|Android/iu.test(userAgent) &&
  /iPhone|iPad|iPod|Macintosh|Mac OS X/iu.test(userAgent)

const engineRate = (speed: number, userAgent: string) =>
  isAppleWebKit(userAgent) ? appleRate(speed) : speed

const pausesByCancelling = (userAgent: string) => /Linux(?!; Android)/u.test(userAgent)

export const browserSpeech = (page: Window & typeof globalThis): SpeechEngine | undefined => {
  if (!('speechSynthesis' in page)) {
    return undefined
  }

  const { speechSynthesis: synthesis, navigator } = page
  const { userAgent } = navigator
  const utterances = new Set<SpeechSynthesisUtterance>()

  const cancel = () => {
    utterances.clear()

    synthesis.cancel()
  }

  page.addEventListener('pagehide', cancel)

  return {
    voices: () =>
      synthesis.getVoices().map((voice) => ({
        id: voice.voiceURI,
        name: voice.name,
        language: voice.lang,
        local: voice.localService,
        standard: voice.default,
      })),
    watchVoices: (changed) => {
      synthesis.addEventListener('voiceschanged', changed)

      return () => synthesis.removeEventListener('voiceschanged', changed)
    },
    languages: () => navigator.languages,
    speak: ({ text, voice, speed }, { started, word, done, failed }) => {
      const chosen = synthesis
        .getVoices()
        .find(({ voiceURI, localService }) => localService && voiceURI === voice)

      if (chosen === undefined) {
        failed()

        return
      }

      const utterance = new page.SpeechSynthesisUtterance(text)

      utterance.voice = chosen

      utterance.lang = chosen.lang

      utterance.rate = engineRate(speed, userAgent)

      utterance.addEventListener('start', started)

      utterance.addEventListener('end', () => {
        utterances.delete(utterance)

        done()
      })

      utterance.addEventListener('error', failed)

      utterance.addEventListener('boundary', ({ name, charIndex }) => {
        if (name === 'word') {
          word(charIndex)
        }
      })

      utterances.add(utterance)

      synthesis.speak(utterance)
    },
    pause: () => synthesis.pause(),
    resume: () => synthesis.resume(),
    cancel,
    idle: () => !synthesis.speaking && !synthesis.pending,
    pausesByCancelling: pausesByCancelling(userAgent),
  }
}
