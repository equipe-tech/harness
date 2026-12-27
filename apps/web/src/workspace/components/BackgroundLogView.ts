import { CommandLog, WatchBackgroundLog } from '@harness/contracts/background-command'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'
import { ReturnFocus } from '#components/ReturnFocus'

import { BackgroundWatch } from '../services/WorkspaceClient.ts'
import { activityAge } from '../thread-summary.ts'
import { ClippedContent } from './ClippedContent.ts'
import { CopyButton } from './CopyButton.ts'

const BackgroundLogViewMessage = UiSchema.TaggedEnum({
  ReceivedLog: { log: CommandLog },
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

const BackgroundLogViewProps = Schema.Struct({
  ...WatchBackgroundLog.payloadSchema.fields,
  active: Schema.Boolean,
  now: Schema.NullOr(Schema.Number),
})

type BackgroundLogViewProps = typeof BackgroundLogViewProps.Type

const quietAfter = 30_000

const emptyText = (log: CommandLog, active: boolean) => {
  if (log.output !== '') {
    return 'No matching lines'
  }

  return active ? 'No output yet' : 'Finished without output'
}

const quietTime = ({ lastOutputAt }: CommandLog, { active, now }: BackgroundLogViewProps) =>
  active && now !== null && lastOutputAt !== undefined && now - lastOutputAt >= quietAfter
    ? `Last output ${activityAge(lastOutputAt, now)} ago`
    : undefined

const commandText = <M>(h: Html.H<M>, command: string) =>
  h.div
    .class('command-text')
    .attrs({ role: 'group', 'aria-label': 'Command' })
    .children(
      ClippedContent(h, {
        key: 'command',
        props: {},
        slots: { content: h.pre.children(`$ ${command}`) },
      }),
      CopyButton(h, { key: 'copy-command', props: { text: command, label: 'Copy command' } }),
    )

type LogHtml = Html.H<typeof BackgroundLogViewMessage.Type>

const logTools = (h: LogHtml, { truncated }: CommandLog, output: string, filter: string) =>
  h.div.class('background-tools').children(
    h.input
      .class(inputClass({ size: 'sm' }))
      .attrs({
        type: 'search',
        'aria-label': 'Filter log lines',
        placeholder: 'Filter log lines',
      })
      .value(filter)
      .onMount(ReturnFocus({ container: '.worker-panel', target: '[data-worker-overview]' }))
      .on('input', ({ value }) => BackgroundLogViewMessage.EditedFilter({ filter: value })),
    truncated &&
      h.span
        .class('background-meta')
        .attr('title', 'Earlier output is no longer available')
        .children('Truncated'),
    output !== '' &&
      CopyButton(h, {
        key: 'copy-log',
        props: { text: output, label: filter.trim() === '' ? 'Copy log' : 'Copy filtered log' },
      }),
  )

const logContent = (h: LogHtml, props: BackgroundLogViewProps, log: CommandLog, filter: string) => {
  const output = filteredLog(log.output, filter)
  const quiet = quietTime(log, props)

  return [
    log.command !== undefined && commandText(h, log.command),
    log.diagnostic !== undefined && h.p.class('background-diagnostic').children(log.diagnostic),
    log.output !== '' && logTools(h, log, output, filter),
    h.div
      .class('background-output')
      .attrs({ role: 'region', 'aria-label': 'Command output', tabindex: '0' })
      .children(
        output === ''
          ? h.p.class('muted').children(emptyText(log, props.active))
          : h.pre.children(output),
      ),
    quiet !== undefined && h.p.class('background-meta').children(quiet),
  ]
}

const failureAlert = (h: LogHtml, reason: WorkspaceError['reason']) =>
  h.div
    .class('background-alert')
    .attr('role', 'alert')
    .children(
      reason === 'NotFound' ? 'Log no longer available.' : 'Log updates interrupted.',
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .on('click', BackgroundLogViewMessage.RetriedLog())
        .children('Retry'),
    )

export const BackgroundLogView = Html.component({
  name: 'BackgroundLogView',
  props: BackgroundLogViewProps,
  model: Schema.Struct({
    attempt: Schema.Natural,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
    log: Schema.NullOr(CommandLog),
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
  view: (h, { failure, log, filter }) =>
    h.div
      .class('background-log')
      .children(
        failure !== null && failureAlert(h, failure),
        log === null
          ? failure === null && h.p.class('muted').attr('role', 'status').children('Loading log…')
          : logContent(h, h.props, log, filter),
      ),
})
