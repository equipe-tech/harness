import type { RunId, ToolCallId } from '@harness/contracts/ids'
import { PlanUpdate, updatePlanToolName } from '@harness/contracts/plan-update'
import type { RecordedAt, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'

import { clippedText } from './clipped-text.ts'

type Step = NonNullable<ThreadDetail['taskList']>['steps'][number]

type TimedStep = Step & { readonly anchorAt?: number }

type Call = {
  readonly sequence: number
  readonly runId: RunId
  readonly steps: ReadonlyArray<Step>
}

type TimedList = Omit<Call, 'steps'> & { readonly steps: ReadonlyArray<TimedStep> }

type Progress = {
  readonly index: number
  readonly calls: ReadonlyMap<ToolCallId, Call>
  readonly list: TimedList | undefined
}

const stepTextLimit = 200

const statuses: Record<PlanUpdate['plan'][number]['status'], Step['status']> = {
  pending: 'Pending',
  in_progress: 'InProgress',
  completed: 'Completed',
}

const decodePlan = Schema.decodeUnknownOption(PlanUpdate)

const planSteps = ({ plan }: PlanUpdate): ReadonlyArray<Step> =>
  plan.flatMap(({ step, status }) => {
    const text = clippedText(step.trim(), stepTextLimit)

    return text === '' ? [] : [{ text, status: statuses[status] }]
  })

const completedStep = (
  step: Step,
  prior: TimedStep | undefined,
  at: number,
  first: boolean,
): TimedStep => {
  if (prior?.status === 'Completed') {
    return prior
  }

  const anchorAt = prior?.status === 'InProgress' || first ? prior?.anchorAt : at
  const durationMs = Math.max(0, at - (anchorAt ?? at))

  return durationMs > 0 ? { ...step, durationMs } : step
}

const withStepDurations = (
  steps: ReadonlyArray<Step>,
  previous: ReadonlyArray<TimedStep>,
  at: number,
): ReadonlyArray<TimedStep> => {
  const paired = steps.map((step, index) => {
    const prior = previous[index]

    return { step, prior: prior?.text === step.text ? prior : undefined }
  })

  const firstCompletion = paired.findIndex(
    ({ step, prior }) => step.status === 'Completed' && prior?.status !== 'Completed',
  )

  return paired.map(({ step, prior }, index) => {
    if (step.status === 'Completed') {
      return completedStep(step, prior, at, index === firstCompletion)
    }

    const keepsAnchor =
      prior?.status === step.status && (step.status === 'InProgress' || firstCompletion === -1)

    return { ...step, anchorAt: (keepsAnchor ? prior.anchorAt : undefined) ?? at }
  })
}

const withoutAnchor = ({ anchorAt: _, ...step }: TimedStep): Step => step

const replaceList = (
  { steps, ...call }: Call,
  list: TimedList | undefined,
  at: typeof RecordedAt.Type,
): TimedList => {
  if (at === null) {
    return { ...call, steps }
  }

  const previous = list?.runId === call.runId ? list.steps : (list?.steps.map(withoutAnchor) ?? [])

  return { ...call, steps: withStepDurations(steps, previous, at) }
}

const startedCall = ({
  sequence,
  runId,
  nested,
}: Extract<ThreadEvent, { _tag: 'ToolCallStarted' }>): Option.Option<Call> =>
  nested?.name === updatePlanToolName
    ? Option.map(decodePlan(nested.arguments), (plan) => ({
        sequence,
        runId,
        steps: planSteps(plan),
      }))
    : Option.none()

const noProgress: Progress = { index: 0, calls: new Map(), list: undefined }

const finishedList = (
  call: Call | undefined,
  list: TimedList | undefined,
  { outcome, recordedAt }: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
) =>
  call && outcome._tag === 'Completed' && call.sequence > (list?.sequence ?? 0)
    ? replaceList(call, list, recordedAt)
    : list

const advance = (history: ReadonlyArray<ThreadEvent>, from: Progress): Progress => {
  const calls = new Map(from.calls)
  let { list } = from

  for (let index = from.index; index < history.length; index += 1) {
    const event = history[index]

    if (event?._tag === 'ToolCallStarted') {
      for (const call of Option.toArray(startedCall(event))) {
        calls.set(event.toolCallId, call)
      }
    } else if (event?._tag === 'ToolCallFinished') {
      list = finishedList(calls.get(event.toolCallId), list, event)

      calls.delete(event.toolCallId)
    }
  }

  return { index: history.length, calls, list }
}

const taskListOf = ({ list }: Progress): Pick<ThreadDetail, 'taskList'> =>
  list ? { taskList: { runId: list.runId, steps: list.steps.map(withoutAnchor) } } : {}

export const projectTaskList = (history: ReadonlyArray<ThreadEvent>) =>
  taskListOf(advance(history, noProgress))

export const makeTaskListProjection = () => {
  const held = new WeakMap<
    ThreadEvent,
    { readonly last: ThreadEvent; readonly progress: Progress }
  >()

  return (history: ReadonlyArray<ThreadEvent>) => {
    const [first] = history
    const last = history.at(-1)

    if (first === undefined || last === undefined) {
      return {}
    }

    const saved = held.get(first)
    const resumes = saved !== undefined && history[saved.progress.index - 1] === saved.last
    const progress = advance(history, resumes ? saved.progress : noProgress)

    held.set(first, { last, progress })

    return taskListOf(progress)
  }
}
