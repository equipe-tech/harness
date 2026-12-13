import { BackgroundLog, WatchBackgroundLog } from '@harness/contracts/background-command'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'
import { ReturnFocus } from '#components/ReturnFocus'

import { BackgroundWatch } from '../services/WorkspaceClient.ts'
import { CopyButton } from './CopyButton.ts'

const BackgroundLogViewMessage = UiSchema.TaggedEnum({
  ReceivedLog: { log: BackgroundLog },
  FailedLog: { reason: WorkspaceError.fields.reason },
  RetriedLog: {},
  EditedFilter: { filter: Schema.String },
})

const filteredLog = (output: string, filter: string) => {
  const query = filter.trim().toLowerCase()

  return query === ''
    ? output
    : output
        .split('\n')
        .filter((line) => line.toLowerCase().includes(query))
        .join('\n')
}

const logText = (log: BackgroundLog, output: string) =>
  output || (log.output === '' ? 'No output yet' : 'No matching lines')

export const BackgroundLogView = Html.component({
  name: 'BackgroundLogView',
  props: WatchBackgroundLog.payloadSchema,
  model: Schema.Struct({
    attempt: Schema.Natural,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
    log: Schema.NullOr(BackgroundLog),
    filter: Schema.String,
  }),
  message: BackgroundLogViewMessage,
}).make({
  init: () => ({ attempt: 0, failure: null, log: null, filter: '' }),
  update: {
    ReceivedLog: ($, { log }) => $.evolve({ log, failure: null }),
    FailedLog: ($, { reason }) => $.evolve({ failure: reason }),
    RetriedLog: ($) => $.evolve({ attempt: $.model.attempt + 1, failure: null, log: null }),
    EditedFilter: ($, { filter }) => $.evolve({ filter }),
  },
  subscriptions: ({ props, model }) => [
    Subscription.make(
      'background-log',
      [props.id, props.commandId, model.attempt],
      ([id, commandId]) =>
        Stream.unwrap(Effect.map(BackgroundWatch, (watch) => watch.log(id, commandId))).pipe(
          Stream.map((log) => BackgroundLogViewMessage.ReceivedLog({ log })),
          Stream.catch(({ reason }) =>
            Stream.succeed(BackgroundLogViewMessage.FailedLog({ reason })),
          ),
        ),
    ),
  ],
  view: (h, { failure, log, filter }) => {
    const output = log === null ? '' : filteredLog(log.output, filter)

    return h.div.class('background-log').children(
      failure !== null &&
        h.div
          .class('background-alert')
          .attr('role', 'alert')
          .children(
            failure === 'NotFound' ? 'Log no longer available.' : 'Log updates interrupted.',
            h.button
              .class(buttonClass({ variant: 'secondary', size: 'xs' }))
              .attr('type', 'button')
              .on('click', BackgroundLogViewMessage.RetriedLog())
              .children('Retry'),
          ),
      log === null
        ? failure === null && h.p.class('muted').attr('role', 'status').children('Loading log…')
        : [
            h.div.class('background-tools').children(
              h.input
                .class(inputClass({ size: 'sm' }))
                .attrs({
                  type: 'search',
                  'aria-label': 'Filter log lines',
                  placeholder: 'Filter log lines',
                })
                .value(filter)
                .onMount(
                  ReturnFocus({ container: '.worker-panel', target: '[data-worker-overview]' }),
                )
                .on('input', ({ value }) =>
                  BackgroundLogViewMessage.EditedFilter({ filter: value }),
                ),
              log.truncated &&
                h.span
                  .class('background-meta')
                  .attr('title', 'Earlier output is no longer available')
                  .children('Truncated'),
              output !== '' &&
                CopyButton(h, {
                  key: 'copy-log',
                  props: {
                    text: output,
                    label: filter.trim() === '' ? 'Copy log' : 'Copy filtered log',
                  },
                }),
            ),
            h.div
              .class('background-output')
              .attrs({ role: 'region', 'aria-label': 'Command output', tabindex: '0' })
              .children(h.pre.children(logText(log, output))),
          ],
    )
  },
})
