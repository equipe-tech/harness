import {
  Context,
  Deferred,
  Effect,
  FiberSet,
  Layer,
  Queue,
  Schema,
  Stream,
  SubscriptionRef,
} from 'effect'
import { Command, UiSchema } from 'effect/ui'

import { pieceSpeech } from './piece-speech.ts'
import { DeviceSpeech } from './speech-engine.ts'
import { readyVoice } from './speech-voices.ts'
import type { TextRange } from './speech-words.ts'
import { speechPieces } from './speech-words.ts'

export const SpeechEvent = UiSchema.TaggedEnum({
  Started: {},
  Finished: {},
  Failed: { reason: Schema.Literals(['NoVoice', 'Stopped']) },
})

type SpeechEvent = typeof SpeechEvent.Type

type SpokenWord = { readonly attempt: number; readonly word: TextRange }

type SpeechRequest = {
  readonly attempt: number
  readonly text: string
  readonly from: number
  readonly continues: boolean
  readonly voice: string
  readonly speed: number
  readonly paused: boolean
}

const SpeechHold = Schema.Struct({ attempt: Schema.Natural, paused: Schema.Boolean })

export class ReadAloudSpeaker extends Context.Service<
  ReadAloudSpeaker,
  {
    readonly speak: (request: SpeechRequest) => Stream.Stream<SpeechEvent>
    readonly words: Stream.Stream<SpokenWord | null>
    readonly hold: (hold: typeof SpeechHold.Type) => Effect.Effect<void>
  }
>()('web/ReadAloudSpeaker') {
  static readonly layer = Layer.effect(
    ReadAloudSpeaker,
    Effect.gen(function* () {
      const engine = yield* DeviceSpeech
      const fork = yield* FiberSet.makeRuntime()

      const holds = yield* SubscriptionRef.make<typeof SpeechHold.Type>({
        attempt: 0,
        paused: false,
      })

      const spoken = yield* SubscriptionRef.make<SpokenWord | null>(null)
      const reporting = new Set<string>()
      let reached = 0

      const speak = ({
        attempt,
        text,
        from: start,
        continues,
        voice,
        speed,
        paused,
      }: SpeechRequest) =>
        Stream.callback<SpeechEvent>((queue) =>
          Effect.gen(function* () {
            const from = continues ? reached : start

            reached = from

            const chosen = engine && (yield* readyVoice(engine, voice))

            if (engine === undefined || chosen === undefined) {
              return Queue.offerUnsafe(queue, SpeechEvent.Failed({ reason: 'NoVoice' }))
            }

            yield* SubscriptionRef.update(holds, (hold) =>
              hold.attempt === attempt ? hold : { attempt, paused },
            )

            let piece: ReturnType<typeof pieceSpeech> | undefined
            let held = (yield* SubscriptionRef.get(holds)).paused

            yield* Effect.addFinalizer(() =>
              Effect.andThen(
                Effect.sync(() => piece?.silence()),
                SubscriptionRef.set(spoken, null),
              ),
            )

            yield* SubscriptionRef.changes(holds).pipe(
              Stream.filter((hold) => hold.attempt === attempt && hold.paused !== held),
              Stream.runForEach((hold) =>
                Effect.sync(() => {
                  held = hold.paused

                  if (held) {
                    piece?.pause()
                  } else {
                    piece?.play()
                  }
                }),
              ),
              Effect.forkScoped({ startImmediately: true }),
            )

            for (const part of speechPieces(text.slice(from))) {
              const ended = yield* Deferred.make<boolean>()
              const settle = (whole: boolean) => Deferred.doneUnsafe(ended, Effect.succeed(whole))

              piece = pieceSpeech(engine, { text: part.text, voice: chosen.id, speed }, reporting, {
                started: () => Queue.offerUnsafe(queue, SpeechEvent.Started()),
                word: (word) => {
                  const offset = from + part.start

                  reached = offset + word.start

                  fork(
                    SubscriptionRef.set(spoken, {
                      attempt,
                      word: { start: reached, end: offset + word.end },
                    }),
                  )
                },
                finished: () => settle(true),
                failed: () => settle(false),
              })

              if (!held) {
                piece.play()
              }

              const speaking = piece

              const stall = Effect.sleep('1 second').pipe(
                Effect.andThen(Effect.sync(() => !held && speaking.stalled())),
                Effect.repeat({ until: (stalled) => stalled }),
                Effect.as(false),
              )

              const whole = yield* Effect.raceFirst(Deferred.await(ended), stall)

              if (!whole) {
                piece.silence()

                return Queue.offerUnsafe(queue, SpeechEvent.Failed({ reason: 'Stopped' }))
              }
            }

            return Queue.offerUnsafe(queue, SpeechEvent.Finished())
          }),
        )

      return {
        speak,
        words: SubscriptionRef.changes(spoken),
        hold: (hold) => SubscriptionRef.set(holds, hold),
      }
    }),
  )
}

export class HoldSpeech extends Command.Service<HoldSpeech>()('read-aloud/HoldSpeech', {
  args: SpeechHold.fields,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ReadAloudSpeaker,
      ({ hold }) =>
        (args) =>
          hold(args),
    ),
  )
}
