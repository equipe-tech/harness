import { StartupProgress, startupSteps } from '@harness/contracts/thread-startup'
import type { StartupStep } from '@harness/contracts/thread-startup'
import { Checkout } from '@harness/contracts/workspace-rpc'
import { Clock, Schedule, Schema, Stream } from 'effect'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { threadStatus } from '#components/ThreadStatus'

import { elapsedText, workDuration } from '../work-summary.ts'

const StartupStepsMessage = UiSchema.TaggedEnum({ UpdatedTime: { now: Schema.Number } })

const StartupStepsProps = Schema.Struct({
  checkout: Checkout,
  progress: Schema.NullOr(StartupProgress),
  failed: Schema.Boolean,
})

type Props = typeof StartupStepsProps.Type

type H = Html.H<typeof StartupStepsMessage.Type>

type StepState = 'Running' | 'Failed' | 'Done' | 'Idle'

const time = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('1 second')),
)

const labels: Record<StartupStep, string> = {
  Project: 'Check project',
  Fetch: 'Fetch base branch',
  Checkout: 'Check out files',
  Agent: 'Start agent',
}

const stepLabel = (step: StartupStep, checkout: Checkout) =>
  step === 'Fetch' && checkout._tag === 'BranchWorktree' ? 'Find branch' : labels[step]

const branchName = (checkout: Checkout) => {
  if (checkout._tag === 'BranchWorktree') {
    return checkout.branch
  }

  if (checkout._tag !== 'NewWorktree') {
    return undefined
  }

  const { base, source } = checkout

  return source === undefined ? base : `${source.remote}/${source.branch}`
}

const stepState = (index: number, current: number, failed: boolean): StepState => {
  if (index !== current) {
    return index < current ? 'Done' : 'Idle'
  }

  return failed ? 'Failed' : 'Running'
}

const stepSpan = ({ steps, endedAt }: StartupProgress, step: StartupStep) => {
  const index = steps.findLastIndex((entry) => entry.step === step)
  const startedAt = steps[index]?.startedAt

  return startedAt === undefined
    ? undefined
    : { startedAt, finishedAt: steps[index + 1]?.startedAt ?? endedAt ?? null }
}

const stepTime = (progress: StartupProgress, step: StartupStep, now: number | null) => {
  const span = stepSpan(progress, step)

  if (span === undefined || span.finishedAt !== null) {
    return span && workDuration(span)
  }

  return now === null ? undefined : elapsedText(now - span.startedAt)
}

const stepRow = (
  h: H,
  state: StepState,
  label: string,
  { detail, elapsed }: { readonly detail?: string; readonly elapsed?: string } = {},
) =>
  h.li
    .class('startup-step')
    .attrs({ 'data-state': state, 'aria-current': state === 'Running' ? 'step' : undefined })
    .children(
      threadStatus(h, state),
      h.span.class(state === 'Running' ? 'working-text' : 'startup-label').children(label),
      detail !== undefined &&
        h.span.class('startup-detail truncate').attr('title', detail).children(detail),
      elapsed !== undefined &&
        h.span.class('startup-elapsed').attr('aria-hidden', 'true').children(elapsed),
    )

const currentStep = ({ checkout, progress }: Props) => {
  const latest = progress?.steps.at(-1)?.step

  return latest === undefined ? 0 : startupSteps(checkout).indexOf(latest)
}

const stepRows = (h: H, props: Props, now: number | null) => {
  const { checkout, progress, failed } = props
  const planned = startupSteps(checkout)
  const current = currentStep(props)
  const ran = new Set(progress?.steps.map(({ step }) => step))
  const branch = branchName(checkout)

  const shown = planned
    .slice(0, failed ? current + 1 : undefined)
    .filter((step, index) => index >= current || ran.has(step))

  const named = shown.includes('Fetch') ? 'Fetch' : 'Checkout'

  return shown.map((step) => {
    const elapsed = progress === null ? undefined : stepTime(progress, step, now)
    const state = stepState(planned.indexOf(step), current, failed)

    return stepRow(h, state, stepLabel(step, checkout), {
      ...(step === named && branch !== undefined && { detail: branch }),
      ...(elapsed !== undefined && { elapsed }),
    }).key(step)
  })
}

const starting = 'Starting chat…'

const announcement = (props: Props) => {
  const step = startupSteps(props.checkout)[currentStep(props)]

  return step === undefined ? starting : stepLabel(step, props.checkout)
}

const summaryRow = (h: H, { checkout, failed }: Props) => {
  if (!failed) {
    return stepRow(h, 'Running', starting)
  }

  return stepRow(
    h,
    'Failed',
    startupSteps(checkout).length > 0 ? 'Worktree setup failed' : 'Chat did not start',
  )
}

export const StartupSteps = Html.component({
  name: 'StartupSteps',
  props: StartupStepsProps,
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: StartupStepsMessage,
}).make({
  init: () => ({ now: null }),
  update: { UpdatedTime: ($, { now }) => $.evolve({ now }) },
  subscriptions: ({ props: { failed, progress } }) =>
    failed || progress === null
      ? []
      : [
          Subscription.make(
            'startup-clock',
            Stream.map(time, (now) => StartupStepsMessage.UpdatedTime({ now })),
          ),
        ],
  view: (h, { now }) => {
    const { checkout, progress, failed } = h.props
    const listed = startupSteps(checkout).length > 0 && (progress !== null || !failed)

    return h.div.children(
      h.div
        .class('visually-hidden')
        .attrs({ role: 'status', 'aria-label': 'Current setup step' })
        .children(!failed && announcement(h.props)),
      h.ol
        .class('startup-steps')
        .attrs({ role: 'list', 'aria-label': 'Chat setup' })
        .children(listed ? stepRows(h, h.props, now) : summaryRow(h, h.props)),
    )
  },
})
