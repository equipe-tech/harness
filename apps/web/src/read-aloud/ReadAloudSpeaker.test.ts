import { expect, test } from 'bun:test'

import { Effect, Fiber, Layer, Stream } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { ReadAloudSpeaker } from './ReadAloudSpeaker.ts'
import { cloudVoice, fakeSpeech, samantha } from './speech-engine.test-utils.ts'
import { DeviceSpeech } from './speech-engine.ts'
import type { SpeechEngine } from './speech-engine.ts'

const request = {
  attempt: 1,
  text: 'First sentence. Second sentence.',
  from: 0,
  continues: false,
  voice: '',
  speed: 1,
  paused: false,
}

const reading = (
  engine: SpeechEngine | undefined,
  body: (
    speaker: ReadAloudSpeaker['Service'],
    events: Array<string>,
  ) => Effect.Effect<void, never, TestClock.TestClock | Scope.Scope>,
) =>
  Effect.gen(function* () {
    yield* body(yield* ReadAloudSpeaker, [])
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ReadAloudSpeaker.layer.pipe(
        Layer.provide(Layer.succeed(DeviceSpeech, engine)),
        Layer.provideMerge(TestClock.layer()),
      ),
    ),
    Effect.runPromise,
  )

const turn = TestClock.adjust(0)

const speak = (
  speaker: ReadAloudSpeaker['Service'],
  events: Array<string>,
  changes: Partial<typeof request> = {},
) =>
  speaker.speak({ ...request, ...changes }).pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => events.push('reason' in event ? event.reason : event._tag)),
    ),
    Effect.forkScoped,
    Effect.tap(() => turn),
  )

test('reads with the chosen local voice until the end', () => {
  const speech = fakeSpeech([samantha, { ...samantha, id: 'daniel', standard: false }])

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events, { voice: 'daniel', speed: 1.25 })

      speech.start()

      speech.say('First')

      expect(speech.spoken[0]).toEqual({ text: 'First sentence. ', voice: 'daniel', speed: 1.25 })

      speech.finish()

      speech.finish()

      yield* turn

      expect(speech.spoken.map(({ text }) => text).join('')).toBe(request.text)
      expect(events.at(-1)).toBe('Finished')
    }),
  )
})

test('waits for voices that load late', () => {
  const speech = fakeSpeech([])

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events)

      yield* TestClock.adjust('1 second')

      expect(speech.spoken).toEqual([])

      speech.install([samantha])

      yield* turn

      expect(speech.spoken[0]?.voice).toBe('samantha')
      expect(events).toEqual([])
    }),
  )
})

test.each([
  ['no speech engine', undefined],
  ['no voice', fakeSpeech([])],
  ['only a voice that sends the text away', fakeSpeech([cloudVoice])],
])('reports %s and speaks nothing', (_name, speech) =>
  reading(speech?.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events, { voice: 'cloud' })

      yield* TestClock.adjust('2 seconds')

      expect(events).toEqual(['NoVoice'])
      expect(speech?.spoken ?? []).toEqual([])
    }),
  ),
)

test.each([
  ['fails', (speech: ReturnType<typeof fakeSpeech>) => speech.fail(), '0 seconds'],
  [
    'stops without an event',
    (speech: ReturnType<typeof fakeSpeech>) => speech.vanish(),
    '3 seconds',
  ],
  ['never makes progress', () => {}, '60 seconds'],
] as const)('reports an engine that %s', (_name, breaks, wait) => {
  const speech = fakeSpeech()

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events)

      breaks(speech)

      yield* TestClock.adjust(wait)

      expect(events).toEqual(['Stopped'])
      expect(speech.speaking()).toEqual([])
    }),
  )
})

test('keeps a pause for as long as the listener wants, and resumes in place', () => {
  const speech = fakeSpeech()

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events)

      speech.start()

      yield* speaker.hold({ attempt: 1, paused: true })

      yield* TestClock.adjust('10 minutes')

      expect(speech.calls.at(-1)).toBe('pause')
      expect(events).toEqual(['Started'])

      yield* speaker.hold({ attempt: 1, paused: false })

      yield* turn

      expect(speech.calls.at(-1)).toBe('resume')
      expect(speech.spoken).toHaveLength(1)
    }),
  )
})

test('reads again from the last word where an engine cannot pause', () => {
  const speech = fakeSpeech([samantha], { pausesByCancelling: true })

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events)

      speech.say('sentence')

      yield* speaker.hold({ attempt: 1, paused: true })

      yield* turn

      expect(speech.speaking()).toEqual([])

      yield* speaker.hold({ attempt: 1, paused: false })

      yield* turn

      expect(speech.speaking()).toEqual(['sentence. Second sentence.'])
    }),
  )
})

test('keeps a pause requested while voices load', () => {
  const speech = fakeSpeech([])

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      yield* speak(speaker, events)

      yield* speaker.hold({ attempt: 1, paused: true })

      speech.install([samantha])

      yield* turn

      expect(speech.spoken).toEqual([])

      yield* speaker.hold({ attempt: 1, paused: false })

      yield* turn

      expect(speech.spoken).toHaveLength(1)
    }),
  )
})

test('silences the engine when its reader leaves, and continues a new speed from the last word', () => {
  const speech = fakeSpeech()

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      const first = yield* speak(speaker, events)

      speech.say('sentence')

      yield* Fiber.interrupt(first)

      expect(speech.speaking()).toEqual([])

      yield* speak(speaker, events, { attempt: 2, continues: true, speed: 1.5 })

      expect(speech.speaking()).toEqual(['sentence. Second sentence.'])
      expect(speech.spoken.at(-1)?.speed).toBe(1.5)
    }),
  )
})

test('follows the words across the pieces of a long response', () => {
  const speech = fakeSpeech()
  const text = `${'word '.repeat(699)}end. Last part.`

  return reading(speech.engine, (speaker, events) =>
    Effect.gen(function* () {
      const words: Array<string> = []

      yield* speaker.words.pipe(
        Stream.runForEach((spoken) =>
          Effect.sync(() => {
            if (spoken !== null) {
              words.push(text.slice(spoken.word.start, spoken.word.end))
            }
          }),
        ),
        Effect.forkScoped,
      )

      yield* speak(speaker, events, { text })

      speech.say('end')

      yield* turn

      speech.finish()

      yield* turn

      speech.say('Last')

      yield* turn

      expect(words).toEqual(['end.', 'Last'])
    }),
  )
})
