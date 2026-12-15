import type { ProviderUsage } from '@harness/contracts/provider-account'
import {
  matchingQuota,
  ResumeSchedule,
  SetQuotaResume,
  ThreadDetail,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { quotaTimestamp } from '../../settings/quota-window.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

export class ChangeQuotaResume extends Command.Service<ChangeQuotaResume>()(
  'workspace/ChangeQuotaResume',
  { args: SetQuotaResume.fields, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.SetQuotaResume(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const QuotaResumeProps = Schema.Struct({
  id: SetQuotaResume.fields.id,
  runId: SetQuotaResume.fields.runId,
  stopSequence: SetQuotaResume.fields.stopSequence,
  model: ThreadDetail.fields.model,
  provider: ThreadDetail.fields.provider,
  account: Schema.NonEmptyString,
  schedule: Schema.optionalKey(ResumeSchedule),
  now: Schema.NullOr(Schema.Number),
  blocked: Schema.Boolean,
})

const QuotaResumeMessage = UiSchema.TaggedEnum({
  ClickedChange: {},
  FailedChange: {},
})

const resetTime = (
  props: typeof QuotaResumeProps.Type,
  usage: AsyncResult.AsyncResult<ProviderUsage, WorkspaceError>,
) => {
  if (props.schedule) {
    return props.schedule.resetsAt
  }

  if (!AsyncResult.isSuccess(usage) || usage.waiting || props.now === null) {
    return
  }

  const quota = matchingQuota(usage.value, props, props.now)

  return quota.resetsAt > 0 && quotaTimestamp(quota.resetsAt) ? quota.resetsAt : undefined
}

export const QuotaResumeNoDeps = Html.component({
  name: 'QuotaResume',
  props: QuotaResumeProps,
  model: Schema.Struct({ pending: Schema.Boolean, failed: Schema.Boolean }),
  message: QuotaResumeMessage,
  queries: {
    usage: { query: GetProviderUsage, args: ({ props }) => (props.schedule ? undefined : {}) },
  },
}).make({
  init: () => ({ pending: false, failed: false }),
  update: {
    ClickedChange: ($) => {
      const resetsAt = resetTime($.props, $.queries.usage)

      if ($.model.pending || $.props.blocked || resetsAt === undefined) {
        return $.model
      }

      const { id, runId, stopSequence, schedule } = $.props

      return $.evolve({ pending: true, failed: false }).run(
        ChangeQuotaResume.make({
          id,
          runId,
          stopSequence,
          change: schedule
            ? { _tag: 'Cancel', token: schedule.token }
            : { _tag: 'Schedule', resetsAt },
        }).pipe(
          Command.match({
            onFailure: () => QuotaResumeMessage.FailedChange(),
            onSuccess: () => Component.noop,
          }),
        ),
      )
    },
    FailedChange: ($) => $.evolve({ pending: false, failed: true }),
  },
  view: (h, { pending, failed }) => {
    const resetsAt = resetTime(h.props, h.queries.usage)

    if (resetsAt === undefined) {
      return h.span
    }

    const { schedule, now } = h.props
    const time = quotaTimestamp(resetsAt)
    const waiting = now !== null && resetsAt <= now
    const status = waiting ? 'Waiting for available quota' : `Auto-resume after ${time}`

    return h.div.class('composer-notice').children(
      h.span.attr('role', 'status').children(schedule ? status : `Quota resets ${time}`),
      ' ',
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attrs({ type: 'button', 'aria-busy': `${pending}` })
        .disabled(pending || h.props.blocked)
        .on('click', QuotaResumeMessage.ClickedChange())
        .children(
          pending ? 'Saving…' : schedule ? 'Cancel auto-resume' : 'Auto-resume after reset',
        ),
      failed && h.span.attr('role', 'alert').children(' Could not change auto-resume. Try again.'),
    )
  },
})

const QuotaResume = QuotaResumeNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetProviderUsage.layer, ChangeQuotaResume.layer).pipe(
      Layer.provide(WorkspaceClient.layer),
    ),
  ),
)

export const quotaResume = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  now: number | null,
  blocked: boolean,
) => {
  const { id, runId, stopSequence, model, provider, quotaResume: resume } = thread

  if (
    !resume ||
    !runId ||
    !stopSequence ||
    thread.status !== 'Failed' ||
    thread.failure?.reason !== 'UsageLimitReached' ||
    thread.archivedAt !== undefined ||
    thread.coordinator !== undefined
  ) {
    return
  }

  return QuotaResume(h, {
    key: JSON.stringify([id, runId, stopSequence, resume.schedule?.token]),
    props: { id, runId, stopSequence, model, provider, now, blocked, ...resume },
  })
}
