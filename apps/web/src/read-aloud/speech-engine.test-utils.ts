import type { SpeechEngine, SpeechVoice } from './speech-engine.ts'

type Spoken = Parameters<SpeechEngine['speak']>[0]

type Events = Parameters<SpeechEngine['speak']>[1]

export const samantha: SpeechVoice = {
  id: 'samantha',
  name: 'Samantha',
  language: 'en-US',
  local: true,
  standard: true,
}

export const cloudVoice: SpeechVoice = {
  id: 'cloud',
  name: 'Cloud',
  language: 'en-US',
  local: false,
  standard: true,
}

export const fakeSpeech = (
  installed: ReadonlyArray<SpeechVoice> = [samantha],
  options: { readonly pausesByCancelling?: boolean } = {},
) => {
  let voices = installed
  let speaking: ReadonlyArray<{ readonly piece: Spoken; readonly events: Events }> = []
  const spoken: Array<Spoken> = []
  const calls: Array<string> = []
  const watchers = new Set<() => void>()

  const engine: SpeechEngine = {
    voices: () => voices,
    watchVoices: (changed) => {
      watchers.add(changed)

      return () => watchers.delete(changed)
    },
    languages: () => ['en-US'],
    speak: (piece, events) => {
      spoken.push(piece)

      speaking = [...speaking, { piece, events }]
    },
    pause: () => {
      calls.push('pause')
    },
    resume: () => {
      calls.push('resume')
    },
    cancel: () => {
      calls.push('cancel')

      speaking = []
    },
    idle: () => speaking.length === 0,
    pausesByCancelling: options.pausesByCancelling ?? false,
  }

  const first = () => {
    const [entry] = speaking

    if (entry === undefined) {
      throw new Error('Nothing is being spoken')
    }

    return entry
  }

  return {
    engine,
    spoken,
    calls,
    speaking: () => speaking.map(({ piece }) => piece.text),
    start: () => first().events.started(),
    say: (word: string) => {
      const at = speaking.findIndex(({ piece }) => piece.text.includes(word))

      if (at === -1) {
        throw new Error(`Not queued: ${word}`)
      }

      for (const { events } of speaking.slice(0, at)) {
        events.done()
      }

      speaking = speaking.slice(at)

      const { piece, events } = first()

      events.word(piece.text.indexOf(word))
    },
    finish: () => {
      const { events } = first()

      speaking = speaking.slice(1)

      events.done()
    },
    fail: () => first().events.failed(),
    vanish: () => {
      speaking = []
    },
    install: (next: ReadonlyArray<SpeechVoice>) => {
      voices = next

      for (const changed of watchers) {
        changed()
      }
    },
  }
}
