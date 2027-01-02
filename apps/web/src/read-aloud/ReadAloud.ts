import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'
import { Command, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { ReadAloudPreferences, ReadingSpeed } from './read-aloud-preferences.ts'
import { HoldSpeech, ReadAloudSpeaker, SpeechEvent } from './ReadAloudSpeaker.ts'
import { replySpeech } from './reply-speech.ts'
import { spokenFrom } from './shown-reply.ts'

const Target = Schema.Struct({ thread: Schema.NullOr(ThreadId), entry: Schema.Number })

const Reading = Schema.Struct({
  ...Target.fields,
  reply: Schema.String,
  from: Schema.Natural,
  continues: Schema.Boolean,
  attempt: Schema.Natural,
  begun: Schema.Boolean,
  paused: Schema.Boolean,
})

const Failure = Schema.Struct({
  ...Target.fields,
  reason: Schema.Literals(['NoVoice', 'Stopped', 'Nothing']),
})

const ReadAloudState = Schema.Struct({
  reading: Schema.NullOr(
    Schema.Struct({
      ...Target.fields,
      reply: Schema.String,
      attempt: Schema.Natural,
      status: Schema.Literals(['Starting', 'Playing', 'Paused']),
    }),
  ),
  failure: Schema.NullOr(Failure),
  speed: ReadingSpeed,
  skipsCode: Schema.Boolean,
})

type Target = typeof Target.Type

export const ReadAloudMessage = UiSchema.TaggedEnum({
  ToggledReading: { ...Target.fields, reply: Schema.String },
  PickedPassage: { source: Schema.Natural },
  PausedReading: {},
  ResumedReading: {},
  StoppedReading: {},
  PickedSpeed: { speed: ReadingSpeed },
  ChangedScope: { previous: ReadAloudPreferences },
  ReceivedSpeech: { attempt: Schema.Natural, event: SpeechEvent },
})

export const sameTarget = (left: Target | null, right: Target) =>
  left !== null && left.thread === right.thread && left.entry === right.entry

export const ReadAloud = Html.component({
  name: 'ReadAloud',
  props: Schema.Struct({
    shown: Schema.Array(Schema.NullOr(ThreadId)),
    preferences: ReadAloudPreferences,
  }),
  model: Schema.Struct({
    attempt: Schema.Natural,
    reading: Schema.NullOr(Reading),
    failure: Schema.NullOr(Failure),
  }),
  message: ReadAloudMessage,
  events: UiSchema.TaggedEnum({ RequestedSpeed: { speed: ReadingSpeed } }),
  restore: false,
  shares: {
    schema: ReadAloudState,
    value: ({
      model: { reading, failure },
      props: { preferences },
    }): typeof ReadAloudState.Type => ({
      reading: reading && {
        thread: reading.thread,
        entry: reading.entry,
        reply: reading.reply,
        attempt: reading.attempt,
        status: reading.paused ? 'Paused' : reading.begun ? 'Playing' : 'Starting',
      },
      failure,
      speed: preferences.speed,
      skipsCode: preferences.skipsCode,
    }),
    receives: [
      'ToggledReading',
      'PickedPassage',
      'PausedReading',
      'ResumedReading',
      'StoppedReading',
      'PickedSpeed',
    ],
  },
}).make({
  init: () => ({ attempt: 0, reading: null, failure: null }),
  onPropsChange: (_props, { preferences }) =>
    ReadAloudMessage.ChangedScope({ previous: preferences }),
  update: {
    ToggledReading: ($, { thread, entry, reply }) => {
      const { reading } = $.model

      if (reading !== null && sameTarget(reading, { thread, entry })) {
        return reading.paused
          ? $.evolve({ reading: { ...reading, paused: false } }).run(
              HoldSpeech.make({ attempt: reading.attempt, paused: false }).pipe(Command.asNoop),
            )
          : $.evolve({ reading: null })
      }

      if (replySpeech(reply, $.props.preferences.skipsCode).text === '') {
        return $.evolve({ reading: null, failure: () => ({ thread, entry, reason: 'Nothing' }) })
      }

      const attempt = $.model.attempt + 1

      return $.evolve({
        attempt,
        failure: null,
        reading: () => ({
          thread,
          entry,
          reply,
          from: 0,
          continues: false,
          attempt,
          begun: false,
          paused: false,
        }),
      })
    },
    PickedPassage: ($, { source }) => {
      const { reading } = $.model
      const speech = reading && replySpeech(reading.reply, $.props.preferences.skipsCode)
      const from = speech ? spokenFrom(speech, source) : undefined

      if (reading === null || from === undefined) {
        return $.model
      }

      const attempt = $.model.attempt + 1

      return $.evolve({
        attempt,
        reading: { ...reading, attempt, from, continues: false, begun: false, paused: false },
      })
    },
    PausedReading: ($) => {
      const { reading } = $.model

      return reading === null || reading.paused
        ? $.model
        : $.evolve({ reading: { ...reading, paused: true } }).run(
            HoldSpeech.make({ attempt: reading.attempt, paused: true }).pipe(Command.asNoop),
          )
    },
    ResumedReading: ($) => {
      const { reading } = $.model

      return reading?.paused
        ? $.evolve({ reading: { ...reading, paused: false } }).run(
            HoldSpeech.make({ attempt: reading.attempt, paused: false }).pipe(Command.asNoop),
          )
        : $.model
    },
    StoppedReading: ($) => $.evolve({ reading: null, failure: null }),
    PickedSpeed: ($, { speed }) => $.emit({ _tag: 'RequestedSpeed', speed }),
    ChangedScope: ($, { previous }) => {
      const { shown, preferences } = $.props
      const { reading, failure } = $.model

      const kept =
        reading !== null &&
        shown.includes(reading.thread) &&
        previous.voice === preferences.voice &&
        previous.skipsCode === preferences.skipsCode
          ? reading
          : null

      const attempt = $.model.attempt + 1

      return $.evolve({
        attempt,
        failure: () => (failure !== null && shown.includes(failure.thread) ? failure : null),
        reading: () =>
          kept !== null && previous.speed !== preferences.speed
            ? { ...kept, attempt, continues: true, begun: false }
            : kept,
      })
    },
    ReceivedSpeech: ($, { attempt, event }) => {
      const { reading } = $.model

      if (reading === null || reading.attempt !== attempt) {
        return $.model
      }

      switch (event._tag) {
        case 'Started':
          return reading.begun ? $.model : $.evolve({ reading: { ...reading, begun: true } })
        case 'Finished':
          return $.evolve({ reading: null })
        case 'Failed':
          return $.evolve({
            reading: null,
            failure: () => ({
              thread: reading.thread,
              entry: reading.entry,
              reason: event.reason,
            }),
          })
      }
    },
  },
  subscriptions: ({ model: { reading }, props: { preferences } }) => [
    reading !== null &&
      Subscription.make(
        `read-aloud-${reading.attempt}`,
        Stream.unwrap(
          Effect.map(ReadAloudSpeaker, ({ speak }) =>
            speak({
              attempt: reading.attempt,
              text: replySpeech(reading.reply, preferences.skipsCode).text,
              from: reading.from,
              continues: reading.continues,
              voice: preferences.voice,
              speed: preferences.speed,
              paused: reading.paused,
            }),
          ),
        ).pipe(
          Stream.map((event) =>
            ReadAloudMessage.ReceivedSpeech({ attempt: reading.attempt, event }),
          ),
        ),
      ),
  ],
  parts: () => ({}),
})
