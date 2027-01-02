import { Effect } from 'effect'

import type { SpeechEngine, SpeechVoice } from './speech-engine.ts'

const baseLanguage = (tag: string) => tag.toLowerCase().split(/[-_]/u)[0] ?? ''

const inLanguage = (voices: ReadonlyArray<SpeechVoice>, languages: ReadonlyArray<string>) => {
  for (const language of languages.map(baseLanguage)) {
    const voice = voices.find((candidate) => baseLanguage(candidate.language) === language)

    if (voice !== undefined) {
      return voice
    }
  }

  return undefined
}

export const localVoices = (engine: SpeechEngine) => engine.voices().filter(({ local }) => local)

const chosenVoice = (engine: SpeechEngine, wanted: string) => {
  const voices = localVoices(engine)

  return (
    voices.find(({ id }) => id === wanted) ??
    voices.find(({ standard }) => standard) ??
    inLanguage(voices, engine.languages()) ??
    voices[0]
  )
}

const voiceWait = '2 seconds'

export const readyVoice = (engine: SpeechEngine, wanted: string) =>
  Effect.callback<SpeechVoice>((resume) => {
    const check = () => {
      const voice = chosenVoice(engine, wanted)

      if (voice !== undefined) {
        resume(Effect.succeed(voice))
      }
    }

    const unwatch = engine.watchVoices(check)

    check()

    return Effect.sync(unwatch)
  }).pipe(Effect.timeoutOrElse({ duration: voiceWait, orElse: () => Effect.succeed(undefined) }))
