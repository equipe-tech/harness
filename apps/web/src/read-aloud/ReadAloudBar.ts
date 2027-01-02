import { ThreadId } from '@harness/contracts/ids'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import type { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import { ReadingSpeed, readingSpeeds, speedLabel } from './read-aloud-preferences.ts'
import { ReadAloud, ReadAloudMessage } from './ReadAloud.ts'
import { ReadAloudSpeaker } from './ReadAloudSpeaker.ts'
import { readingHighlight } from './reading-highlight.ts'
import { replySpeech } from './reply-speech.ts'

const surfaces = '.side-chat, .sheet, .worker-panel'

const BarMessage = UiSchema.TaggedEnum({
  ClickedPause: {},
  ClickedResume: {},
  ClickedStop: {},
  ClickedReturn: {},
  StartedMedia: {},
  MovedAway: { away: Schema.NullOr(Schema.Literals(['Above', 'Below'])) },
  PickedWord: { source: Schema.Natural },
  ChangedSpeedMenu: { open: Schema.Boolean },
  PickedSpeed: { speed: Schema.String },
})

type H = Html.H<typeof BarMessage.Type>

const TrackReading = Mount.makeStream(
  'TrackReading',
  {
    args: {
      entry: Schema.Number,
      attempt: Schema.Natural,
      reply: Schema.String,
      skipsCode: Schema.Boolean,
      returns: Schema.Natural,
    },
  },
  (label: HTMLElement, initial, changes) =>
    Stream.callback<typeof BarMessage.Type, never, ReadAloudSpeaker>((queue) =>
      Effect.gen(function* () {
        const timeline = label.closest?.(surfaces)?.querySelector<HTMLElement>('.timeline')

        if (!timeline) {
          return
        }

        const { words } = yield* ReadAloudSpeaker
        const listening = new AbortController()
        const { signal } = listening

        yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

        const highlight = readingHighlight(
          timeline,
          initial.entry,
          replySpeech(initial.reply, initial.skipsCode),
          {
            moved: (away) => Queue.offerUnsafe(queue, BarMessage.MovedAway({ away })),
            picked: (source) => Queue.offerUnsafe(queue, BarMessage.PickedWord({ source })),
          },
          signal,
        )

        timeline.ownerDocument.addEventListener(
          'play',
          () => Queue.offerUnsafe(queue, BarMessage.StartedMedia()),
          { capture: true, signal },
        )

        let { attempt, returns } = initial

        yield* words.pipe(
          Stream.runForEach((spoken) =>
            Effect.sync(() => highlight.spoke(spoken?.attempt === attempt ? spoken.word : null)),
          ),
          Effect.forkScoped,
        )

        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            attempt = args.attempt

            if (args.returns !== returns) {
              returns = args.returns

              highlight.comeBack()
            }
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

const SpeedSelect = makeSelect({ value: Schema.String })

const speeds = readingSpeeds.map((speed) => ({ value: String(speed), label: speedLabel(speed) }))

const isSpeed = Schema.is(ReadingSpeed)

const speedMenu = (h: H, open: boolean, speed: number) =>
  SpeedSelect(h, {
    key: 'speed',
    props: {
      open,
      value: String(speed),
      items: speeds,
      side: 'top',
      align: 'end',
      sideOffset: 6,
    },
    onEmit: {
      Picked: ({ value }) =>
        typeof value === 'string' ? BarMessage.PickedSpeed({ speed: value }) : undefined,
      RequestedOpen: () => BarMessage.ChangedSpeedMenu({ open: true }),
      RequestedClose: () => BarMessage.ChangedSpeedMenu({ open: false }),
      Settled: () => undefined,
    },
    view: (parts) =>
      h.div.class('read-aloud-speed').children(
        parts
          .trigger(
            h.button
              .class(buttonClass({ variant: 'ghost', size: 'xs' }))
              .attrs({ type: 'button', 'aria-label': `Reading speed, ${speedLabel(speed)}` }),
          )
          .children(parts.value(h.span)),
        parts.positioner(h.div.class('menu-positioner')).children(
          parts.popup(h.div.class('menu')).children(
            speeds.map((item) =>
              parts
                .item({
                  element: h.div.key(item.value).class('menu-item'),
                  value: item.value,
                })
                .children(
                  parts.itemText(h.div).children(item.label),
                  parts
                    .itemIndicator({ element: h.span.class('menu-check'), value: item.value })
                    ?.children(icon(h, 'check')),
                ),
            ),
          ),
        ),
      ),
  })

const control = (h: H, label: string, name: IconName, message: typeof BarMessage.Type) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': label })
    .on('click', message)
    .children(icon(h, name))

const failures = {
  NoVoice: 'This device has no voice to read with. Install one in the system settings.',
  Stopped: 'The voice stopped before the end of the response.',
  Nothing: 'This response has no text to read aloud.',
} as const

const statuses = {
  Starting: 'Preparing to read',
  Playing: 'Reading aloud',
  Paused: 'Paused',
} as const

const BarModel = Schema.Struct({
  away: Schema.NullOr(Schema.Literals(['Above', 'Below'])),
  returns: Schema.Natural,
  speedMenu: Schema.Boolean,
})

type Aloud = Component.Shared.Value<typeof ReadAloud>

const readingBar = (
  h: H,
  { away, returns, speedMenu: open }: typeof BarModel.Type,
  { speed, skipsCode }: Aloud,
  { entry, attempt, reply, status }: NonNullable<Aloud['reading']>,
) =>
  h.div
    .key(`reading-${entry}`)
    .class('read-aloud-bar')
    .attrs({ role: 'group', 'aria-label': 'Read aloud' })
    .onMount(ReturnFocus({ container: surfaces, target: '.timeline' }))
    .children(
      status === 'Paused'
        ? control(h, 'Resume reading', 'play', BarMessage.ClickedResume())
        : control(h, 'Pause reading', 'pause', BarMessage.ClickedPause()),
      h.span
        .class('read-aloud-status truncate')
        .onMount(TrackReading({ entry, attempt, reply, skipsCode, returns }))
        .children(statuses[status]),
      away !== null &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .on('click', BarMessage.ClickedReturn())
          .children(icon(h, away === 'Above' ? 'chevronUp' : 'chevronDown'), 'Jump to current'),
      speedMenu(h, open, speed),
      control(h, 'Stop reading', 'stop', BarMessage.ClickedStop()),
    )

export const ReadAloudBar = Html.component({
  name: 'ReadAloudBar',
  props: Schema.Struct({ thread: ThreadId }),
  model: BarModel,
  message: BarMessage,
  reads: { aloud: { provider: ReadAloud, optional: true } },
}).make({
  init: () => ({ away: null, returns: 0, speedMenu: false }),
  update: {
    ClickedPause: ($) => $.send(ReadAloud, ReadAloudMessage.PausedReading()),
    ClickedResume: ($) => $.send(ReadAloud, ReadAloudMessage.ResumedReading()),
    ClickedStop: ($) =>
      $.evolve({ away: null, speedMenu: false }).send(ReadAloud, ReadAloudMessage.StoppedReading()),
    ClickedReturn: ($) => $.evolve({ returns: $.model.returns + 1 }),
    StartedMedia: ($) => $.send(ReadAloud, ReadAloudMessage.PausedReading()),
    MovedAway: ($, { away }) => $.evolve({ away: () => away }),
    PickedWord: ($, { source }) => $.send(ReadAloud, ReadAloudMessage.PickedPassage({ source })),
    ChangedSpeedMenu: ($, { open }) => $.evolve({ speedMenu: open }),
    PickedSpeed: ($, { speed }) => {
      const picked = Number(speed)

      return isSpeed(picked)
        ? $.evolve({ speedMenu: false }).send(
            ReadAloud,
            ReadAloudMessage.PickedSpeed({ speed: picked }),
          )
        : $.model
    },
  },
  view: (h, model) => {
    const { aloud } = h.reads
    const { thread } = h.props

    if (aloud?.reading?.thread === thread) {
      return readingBar(h, model, aloud, aloud.reading)
    }

    return aloud?.failure?.thread === thread
      ? h.div
          .key('failure')
          .class('read-aloud-bar')
          .children(
            h.span
              .class('read-aloud-failure')
              .attr('role', 'alert')
              .children(failures[aloud.failure.reason]),
            control(h, 'Dismiss', 'close', BarMessage.ClickedStop()),
          )
      : h.div.key('silent').attr('hidden', '')
  },
})
