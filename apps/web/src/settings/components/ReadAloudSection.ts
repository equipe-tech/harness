import { Effect, Queue, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

import {
  ReadAloudPreferences,
  ReadingSpeed,
  readingSpeeds,
  speedLabel,
} from '../../read-aloud/read-aloud-preferences.ts'
import { ReadAloud, ReadAloudMessage } from '../../read-aloud/ReadAloud.ts'
import { DeviceSpeech } from '../../read-aloud/speech-engine.ts'
import { localVoices, readyVoice } from '../../read-aloud/speech-voices.ts'
import { settingsSection } from './SettingsSection.ts'
import { settingsSelectRow } from './SettingsSelect.ts'
import { switchRow } from './SwitchRow.ts'

const Voices = Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String }))

const SectionMessage = UiSchema.TaggedEnum({
  LoadedVoices: { voices: Voices },
  ChangedVoiceMenu: { open: Schema.Boolean },
  PickedVoice: { voice: Schema.String },
  ChangedSpeedMenu: { open: Schema.Boolean },
  PickedSpeed: { speed: Schema.String },
  ToggledCode: { skipsCode: Schema.Boolean },
  ClickedPreview: {},
})

const VoiceSelect = makeSelect({ value: Schema.String })

const SpeedSelect = makeSelect({ value: Schema.String })

const defaultVoice = { value: '', label: 'Default' }

const speeds = readingSpeeds.map((speed) => ({ value: String(speed), label: speedLabel(speed) }))

const isSpeed = Schema.is(ReadingSpeed)

const preview = {
  thread: null,
  entry: 0,
  reply: 'This is Harness. The response of your agent is ready to read aloud.',
}

const installedVoices = Stream.callback<typeof SectionMessage.Type>((queue) =>
  Effect.gen(function* () {
    const engine = yield* DeviceSpeech

    const report = () =>
      Queue.offerUnsafe(
        queue,
        SectionMessage.LoadedVoices({
          voices: (engine === undefined ? [] : localVoices(engine)).map(
            ({ id, name, language }) => ({ value: id, label: `${name} (${language})` }),
          ),
        }),
      )

    if (engine !== undefined) {
      yield* Effect.acquireRelease(
        Effect.sync(() => engine.watchVoices(report)),
        (unwatch) => Effect.sync(unwatch),
      )

      yield* readyVoice(engine, '')
    }

    report()
  }),
)

const previewRow = (
  h: Html.H<typeof SectionMessage.Type>,
  aloud: Component.Shared.Value<typeof ReadAloud> | undefined,
  silent: boolean,
) => {
  const stopped = aloud?.failure?.thread === null && aloud.failure.reason === 'Stopped'

  return h.div.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').children('Preview'),
        stopped &&
          h.span
            .class('settings-row-detail')
            .attr('role', 'alert')
            .children('The voice stopped before the end.'),
      ),
    h.button
      .class(buttonClass({ variant: 'secondary' }))
      .attrs({ type: 'button', disabled: silent ? '' : undefined })
      .on('click', SectionMessage.ClickedPreview())
      .children(aloud?.reading?.thread === null ? 'Stop preview' : 'Play preview'),
  )
}

export const ReadAloudSection = Html.component({
  name: 'ReadAloudSection',
  props: Schema.Struct({ preferences: ReadAloudPreferences }),
  model: Schema.Struct({
    voices: Schema.NullOr(Voices),
    voiceMenu: Schema.Boolean,
    speedMenu: Schema.Boolean,
  }),
  message: SectionMessage,
  events: UiSchema.TaggedEnum({ RequestedReading: { preferences: ReadAloudPreferences } }),
  reads: { aloud: { provider: ReadAloud, optional: true } },
}).make({
  init: () => ({ voices: null, voiceMenu: false, speedMenu: false }),
  update: {
    LoadedVoices: ($, { voices }) => $.evolve({ voices: () => voices }),
    ChangedVoiceMenu: ($, { open }) => $.evolve({ voiceMenu: open }),
    PickedVoice: ($, { voice }) =>
      $.evolve({ voiceMenu: false }).emit({
        _tag: 'RequestedReading',
        preferences: { ...$.props.preferences, voice },
      }),
    ChangedSpeedMenu: ($, { open }) => $.evolve({ speedMenu: open }),
    PickedSpeed: ($, { speed }) => {
      const picked = Number(speed)

      return isSpeed(picked)
        ? $.evolve({ speedMenu: false }).emit({
            _tag: 'RequestedReading',
            preferences: { ...$.props.preferences, speed: picked },
          })
        : $.model
    },
    ToggledCode: ($, { skipsCode }) =>
      $.emit({ _tag: 'RequestedReading', preferences: { ...$.props.preferences, skipsCode } }),
    ClickedPreview: ($) => $.send(ReadAloud, ReadAloudMessage.ToggledReading(preview)),
  },
  subscriptions: () => [Subscription.make('installed-voices', installedVoices)],
  view: (h, { voices, voiceMenu, speedMenu }) => {
    const { preferences } = h.props
    const { aloud } = h.reads
    const items = [defaultVoice, ...(voices ?? [])]
    const silent = voices?.length === 0

    return settingsSection(
      h,
      { id: 'settings-read-aloud', title: 'Read aloud' },
      h.div.class('settings-rows').children(
        settingsSelectRow(h, 'Voice', VoiceSelect, {
          key: 'read-aloud-voice',
          open: voiceMenu,
          value: items.some(({ value }) => value === preferences.voice) ? preferences.voice : '',
          items,
          ...(silent && { detail: 'This device has no voice to read with.' }),
          picked: (voice) => SectionMessage.PickedVoice({ voice }),
          changedOpen: (open) => SectionMessage.ChangedVoiceMenu({ open }),
        }),
        settingsSelectRow(h, 'Reading speed', SpeedSelect, {
          key: 'read-aloud-speed',
          open: speedMenu,
          value: String(preferences.speed),
          items: speeds,
          picked: (speed) => SectionMessage.PickedSpeed({ speed }),
          changedOpen: (open) => SectionMessage.ChangedSpeedMenu({ open }),
        }),
        switchRow(h, {
          id: 'read-aloud-skips-code',
          title: 'Skip code blocks',
          detail: 'Inline names are still read.',
          checked: preferences.skipsCode,
          toggled: (skipsCode) => SectionMessage.ToggledCode({ skipsCode }),
        }),
        previewRow(h, aloud, silent),
      ),
    )
  },
})
