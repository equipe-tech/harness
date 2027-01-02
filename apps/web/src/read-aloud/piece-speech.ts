import type { SpeechEngine } from './speech-engine.ts'
import type { TextRange } from './speech-words.ts'
import { sentenceEnds, spokenWordAt } from './speech-words.ts'

type PieceSpeech = {
  readonly text: string
  readonly voice: string
  readonly speed: number
}

type Listener = {
  readonly started: () => void
  readonly word: (word: TextRange) => void
  readonly finished: () => void
  readonly failed: () => void
}

const whileCurrent = (isCurrent: () => boolean, run: () => void) => () => {
  if (isCurrent()) {
    run()
  }
}

const quietLimit = 10

const slowestReading = 2

export const pieceSpeech = (
  engine: SpeechEngine,
  { text, voice, speed }: PieceSpeech,
  reporting: Set<string>,
  listener: Listener,
) => {
  let offset = 0
  let generation = 0
  let begun = false
  let quiet = 0
  let idle = 0

  const heard = () => {
    quiet = 0

    idle = 0

    listener.started()
  }

  const speak = () => {
    generation += 1

    const current = generation
    const isCurrent = () => current === generation
    let queuedTo = offset

    const ends = reporting.has(voice)
      ? [text.length]
      : sentenceEnds(text).filter((end) => end > offset)

    const queue = (end: number) => {
      const start = queuedTo

      queuedTo = end

      engine.speak(
        { text: text.slice(start, end), voice, speed },
        {
          started: whileCurrent(isCurrent, heard),
          word: (index) => {
            if (isCurrent()) {
              heard()

              reporting.add(voice)

              offset = start + index

              listener.word(spokenWordAt(text, offset))

              if (queuedTo < text.length) {
                queue(text.length)
              }
            }
          },
          done: whileCurrent(isCurrent, () => {
            heard()

            offset = end

            if (end === text.length) {
              listener.finished()
            } else if (queuedTo === end) {
              ends.slice(1).forEach(queue)
            }
          }),
          failed: whileCurrent(isCurrent, listener.failed),
        },
      )
    }

    queue(ends[0] ?? text.length)
  }

  const silence = () => {
    generation += 1

    engine.cancel()
  }

  return {
    play: () => {
      engine.resume()

      quiet = 0

      idle = 0

      if (!begun) {
        begun = true

        speak()
      }
    },
    pause: () => {
      if (!engine.pausesByCancelling) {
        engine.pause()

        return
      }

      silence()

      begun = false
    },
    silence,
    stalled: () => {
      quiet += 1

      idle = engine.idle() ? idle + 1 : 0

      return idle > 1 || quiet > quietLimit + (text.length - offset) / (slowestReading * speed)
    },
  }
}
