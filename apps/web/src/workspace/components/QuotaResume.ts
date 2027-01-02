import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import { TeamLimitPause } from '@harness/contracts/team-limit'
import {
  ContinueWithModel,
  matchingQuota,
  ResumeSchedule,
  SetQuotaResume,
  ThreadDetail,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { providerIcon } from '#components/Icon'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { ModelPreferences } from '../../settings/model-preferences.ts'
import { quotaMoment, quotaTimestamp } from '../../settings/quota-window.ts'
import { accountGuidance, checkoutFailureText } from '../checkout-failure.ts'
import { inputRetry } from '../input-retry.ts'
import { otherProviderModel, quotaPaused, usageLimitOwner } from '../quota-pause.ts'
import { WorkspaceClient, workspaceCall } from '../services/WorkspaceClient.ts'
import { checkoutRecovery } from './CheckoutRecovery.ts'
import { quotaWindows } from './QuotaWindows.ts'

export class ChangeQuotaResume extends Command.Service<ChangeQuotaResume>()(
  'workspace/ChangeQuotaResume',
  { args: SetQuotaResume.fields, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.SetQuotaResume))
}

export class ContinueOnModel extends Command.Service<ContinueOnModel>()(
  'workspace/ContinueOnModel',
  { args: ContinueWithModel.fields, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.ContinueWithModel))
}

const QuotaResumeProps = Schema.Struct({
  id: SetQuotaResume.fields.id,
  runId: SetQuotaResume.fields.runId,
  stopSequence: SetQuotaResume.fields.stopSequence,
  model: ThreadDetail.fields.model,
  provider: ThreadDetail.fields.provider,
  thinking: ThreadDetail.fields.thinking,
  speed: ThreadDetail.fields.speed,
  account: Schema.NonEmptyString,
  schedule: Schema.optionalKey(ResumeSchedule),
  teamLimit: Schema.optionalKey(TeamLimitPause),
  now: Schema.NullOr(Schema.Number),
  blocked: Schema.Boolean,
  retry: Schema.Boolean,
  preferences: ModelPreferences,
})

const Failure = Schema.Struct({
  action: Schema.Literals(['Resume', 'Continue']),
  reason: WorkspaceError.fields.reason,
})

const retriedContinuation = inputRetry(ContinueWithModel)

const QuotaResumeMessage = UiSchema.TaggedEnum({
  ClickedChange: {},
  ClickedContinue: { inputId: InputId },
  Failed: Failure.fields,
  ClickedAccount: {},
  ChangedResets: { open: Schema.Boolean },
})

const failures = {
  Resume: 'Could not change the resume. Try again.',
  Continue: 'Could not continue with the other model. Try again.',
} as const

const failureNotice = <M>(h: Html.H<M>, id: ThreadId, { action, reason }: typeof Failure.Type) =>
  checkoutRecovery(h, id, reason) ??
  h.p
    .attr('role', 'alert')
    .children(
      reason === 'InvalidAccount'
        ? accountGuidance
        : (checkoutFailureText(reason) ?? failures[action]),
    )

const QuotaResumeEvents = UiSchema.TaggedEnum({ RequestedAccount: {} })

type Usage = AsyncResult.AsyncResult<ProviderUsage, WorkspaceError>

type Choices = AsyncResult.AsyncResult<NewChat, WorkspaceError>

const alternative = (props: typeof QuotaResumeProps.Type, choices: Choices) =>
  AsyncResult.isSuccess(choices)
    ? otherProviderModel(choices.value, props.preferences, props)
    : undefined

const currentQuota = (props: typeof QuotaResumeProps.Type, usage: Usage) =>
  !AsyncResult.isSuccess(usage) || props.now === null
    ? undefined
    : matchingQuota(usage.value, props, props.now)

const resetTime = (props: typeof QuotaResumeProps.Type, usage: Usage) => {
  if (props.schedule) {
    return props.schedule.resetsAt
  }

  if (props.teamLimit) {
    const { resetsAt } = props.teamLimit

    return props.now !== null && resetsAt > props.now ? resetsAt : undefined
  }

  const quota = currentQuota(props, usage)

  if (quota === undefined) {
    return
  }

  return quota.resetsAt > 0 && quotaTimestamp(quota.resetsAt) ? quota.resetsAt : undefined
}

const stateBadge = <M>(h: Html.H<M>, text: string, armed: boolean) =>
  h.span
    .class(badgeClass({}), 'quota-limit-state')
    .attrs({ role: 'status', 'data-armed': armed ? '' : undefined })
    .children(text)

const moment = (resetsAt: number, now: number | null) => quotaMoment(resetsAt, now ?? resetsAt)

const scheduledState = (resetsAt: number, now: number | null) =>
  now !== null && resetsAt <= now ? 'Waiting for quota' : `Resumes ${moment(resetsAt, now)}`

const limitTitle = ({ provider, teamLimit }: typeof QuotaResumeProps.Type) =>
  teamLimit
    ? `Team limit of ${teamLimit.percent}% reached`
    : `${usageLimitOwner[provider]} usage limit reached`

const continueAction = <M>(
  h: Html.H<M>,
  props: typeof QuotaResumeProps.Type,
  usage: Usage,
  pending: boolean,
) =>
  props.teamLimit &&
  resetTime(props, usage) !== undefined &&
  h.button
    .class(buttonClass({ variant: 'secondary', size: 'xs' }))
    .attr('type', 'submit')
    .disabled(pending || !props.retry)
    .children('Continue')

const pauseAction = <M>(
  h: Html.H<M>,
  props: typeof QuotaResumeProps.Type,
  usage: Usage,
  pending: boolean,
  clicked: M,
) => {
  const { schedule, now, blocked, retry } = props
  const resetsAt = resetTime(props, usage)
  const ghost = h.button.class(buttonClass({ variant: 'ghost', size: 'xs' }))

  if (resetsAt !== undefined) {
    return ghost
      .attrs({ type: 'button', 'aria-busy': `${pending}` })
      .disabled(pending || blocked)
      .on('click', clicked)
      .children(schedule ? 'Don’t resume' : `Resume ${moment(resetsAt, now)}`)
  }

  return (
    AsyncResult.isSuccess(usage) &&
    ghost
      .attr('type', 'submit')
      .disabled(pending || !retry)
      .children('Retry')
  )
}

export const QuotaResumeNoDeps = Html.component({
  name: 'QuotaResume',
  props: QuotaResumeProps,
  model: Schema.Struct({
    pending: Schema.Boolean,
    failed: Schema.NullOr(Failure),
    continuation: Schema.NullOr(ContinueWithModel),
    resets: Schema.Boolean,
  }),
  message: QuotaResumeMessage,
  events: QuotaResumeEvents,
  queries: {
    usage: { query: GetProviderUsage, args: () => ({}) },
    choices: { query: GetNewChat, args: () => ({}) },
  },
}).make({
  init: () => ({ pending: false, failed: null, continuation: null, resets: false }),
  update: {
    ClickedChange: ($) => {
      const resetsAt = resetTime($.props, $.queries.usage)

      if ($.model.pending || $.props.blocked || resetsAt === undefined) {
        return $.model
      }

      const { id, runId, stopSequence, schedule } = $.props

      return $.evolve({ pending: true, failed: null }).run(
        ChangeQuotaResume.make({
          id,
          runId,
          stopSequence,
          change: schedule
            ? { _tag: 'Cancel', token: schedule.token }
            : { _tag: 'Schedule', resetsAt },
        }).pipe(
          Command.match({
            onFailure: ({ reason }) => QuotaResumeMessage.Failed({ action: 'Resume', reason }),
            onSuccess: () => Component.noop,
          }),
        ),
      )
    },
    ClickedContinue: ($, { inputId }) => {
      const target = alternative($.props, $.queries.choices)

      if ($.model.pending || $.props.blocked || target === undefined) {
        return $.model
      }

      const { id, runId, stopSequence } = $.props
      const { model, thinking, speed } = target

      const continuation = retriedContinuation($.model.continuation, {
        id,
        runId,
        stopSequence,
        inputId,
        model,
        thinking,
        speed,
      })

      return $.evolve({ pending: true, failed: null, continuation }).run(
        ContinueOnModel.make(continuation).pipe(
          Command.match({
            onFailure: ({ reason }) => QuotaResumeMessage.Failed({ action: 'Continue', reason }),
            onSuccess: () => Component.noop,
          }),
        ),
      )
    },
    Failed: ($, { action, reason }) => $.evolve({ pending: false, failed: { action, reason } }),
    ClickedAccount: ($) => $.emit(QuotaResumeEvents.RequestedAccount()),
    ChangedResets: ($, { open }) => $.evolve({ resets: open }),
  },
  view: (h, { pending, failed, resets }) => {
    const { schedule, now, provider, blocked } = h.props
    const windows = currentQuota(h.props, h.queries.usage)?.windows ?? []
    const target = alternative(h.props, h.queries.choices)

    return h.div
      .class('quota-limit')
      .attr('aria-label', 'Usage limit')
      .children(
        h.div
          .class('quota-limit-header')
          .children(
            providerIcon(h, provider),
            h.span.class('quota-limit-title truncate').children(limitTitle(h.props)),
            now !== null &&
              windows.length > 0 &&
              quotaWindows(h, windows, now, resets, (open) =>
                QuotaResumeMessage.ChangedResets({ open }),
              ),
            schedule
              ? stateBadge(h, scheduledState(schedule.resetsAt, now), true)
              : stateBadge(h, 'Paused', false),
          ),
        h.div.class('quota-limit-actions').children(
          continueAction(h, h.props, h.queries.usage, pending),
          h.button
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attr('type', 'button')
            .on('click', QuotaResumeMessage.ClickedAccount())
            .children(`Add ${provider} account`),
          target &&
            h.button
              .class(buttonClass({ variant: 'secondary', size: 'xs' }))
              .attrs({ type: 'button', 'aria-busy': `${pending}` })
              .disabled(pending || blocked)
              .on('click', () =>
                QuotaResumeMessage.ClickedContinue({ inputId: InputId.make(crypto.randomUUID()) }),
              )
              .children(`Continue with ${target.name}`),
          pauseAction(h, h.props, h.queries.usage, pending, QuotaResumeMessage.ClickedChange()),
        ),
        failed && failureNotice(h, h.props.id, failed),
      )
  },
})

const QuotaResume = QuotaResumeNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetProviderUsage.layer,
      GetNewChat.layer,
      ChangeQuotaResume.layer,
      ContinueOnModel.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)

export type QuotaControls<M> = {
  readonly blocked: boolean
  readonly retry: boolean
  readonly preferences: ModelPreferences
  readonly addAccount: M
}

export const quotaResume = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  now: number | null,
  controls: QuotaControls<M>,
) => {
  const { id, model, provider, thinking, speed, quotaResume: resume } = thread
  const { blocked, retry, preferences } = controls

  if (!quotaPaused(thread) || !resume) {
    return
  }

  return QuotaResume(h, {
    key: JSON.stringify([id, resume.runId, resume.stopSequence, resume.schedule?.token]),
    props: { id, model, provider, thinking, speed, ...resume, now, blocked, retry, preferences },
    onEmit: { RequestedAccount: () => controls.addAccount },
  })
}
