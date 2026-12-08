import { Effect } from 'effect'

import type { CompletionSound } from './preferences.ts'

type Tone = {
  readonly frequency: number
  readonly start: number
  readonly length: number
}

const tones: Record<Exclude<CompletionSound, 'None'>, ReadonlyArray<Tone>> = {
  Chime: [
    { frequency: 880, start: 0, length: 0.2 },
    { frequency: 1318.5, start: 0.12, length: 0.36 },
  ],
  Ping: [{ frequency: 1568, start: 0, length: 0.28 }],
}

const volume = 0.12

const playTone = (context: AudioContext, { frequency, start, length }: Tone) => {
  const oscillator = context.createOscillator()
  const gain = context.createGain()
  const at = context.currentTime + start

  oscillator.type = 'sine'

  oscillator.frequency.value = frequency

  gain.gain.setValueAtTime(0, at)

  gain.gain.linearRampToValueAtTime(volume, at + 0.01)

  gain.gain.exponentialRampToValueAtTime(0.0001, at + length)

  oscillator.connect(gain).connect(context.destination)

  oscillator.start(at)

  oscillator.stop(at + length)
}

export const playCompletionSound = (sound: CompletionSound) =>
  Effect.sync(() => {
    if (sound === 'None' || typeof AudioContext === 'undefined') {
      return
    }

    const context = new AudioContext()
    const notes = tones[sound]
    const seconds = Math.max(...notes.map(({ start, length }) => start + length))

    let closing = false

    const close = () => {
      if (!closing) {
        closing = true

        void context.close()
      }
    }

    notes.forEach((tone) => playTone(context, tone))

    window.setTimeout(close, (seconds + 0.1) * 1000)

    void context.resume().catch(close)
  })
