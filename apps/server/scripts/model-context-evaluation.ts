import type { ModelContext, PendingInput } from '@harness/agent-loop/thread-projections'
import { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import type { Coverage } from './model-context-coverage.ts'
import type { DifferenceLog } from './model-context-diff.ts'
import type { History } from './model-context-histories.ts'
import type { Implementation } from './model-context-implementation.ts'
import type { ToolSet } from './model-context-inputs.ts'
import { evaluateOperations } from './model-context-operation-evaluation.ts'
import type { OperationSession } from './model-context-operation-evaluation.ts'
import type { Point } from './model-context-points.ts'
import { addSample, pairMap } from './model-context-timings.ts'
import type { Pair, Samples, Side } from './model-context-timings.ts'

export type Configuration = { readonly window: number; readonly imageInput: boolean }

export type Site = Point & Partial<Configuration>

export type Session = {
  readonly implementations: Pair<Implementation>
  readonly history: History
  readonly toolSet: ToolSet
  readonly configurations: ReadonlyArray<Configuration>
  readonly imageRequestByteLimit: number
  readonly coverage: Coverage
  readonly differences: DifferenceLog<Site>
  readonly operational: OperationSession
}

export type Step = <A>(
  name: string,
  run: (implementation: Implementation, side: Side) => A,
) => Pair<A>

type Withheld = ReturnType<Implementation['attachments']['withheldThrough']>

type Prepared = {
  readonly planned: Pair<ReadonlyArray<ThreadEvent>>
  readonly current: Pair<ModelContext>
  readonly runId: Pair<RunId>
  readonly withheld: Pair<Withheld>
}

type ResponseEnd = Extract<ThreadEvent, { readonly _tag: 'ResponseEnded' }>

const syntheticRun = RunId.make('00000000-0000-4000-8000-00000000c0de')

const unmeasuredModel = 'model-context-unmeasured'

const makeStep =
  (implementations: Pair<Implementation>, first: Side, samples: Samples | undefined): Step =>
  (name, run) => {
    const timed = (side: Side) => {
      const started = performance.now()
      const value = run(implementations[side], side)

      if (samples) {
        addSample(samples, name, side, performance.now() - started)
      }

      return value
    }

    if (first === 'reference') {
      const reference = timed('reference')

      return { reference, candidate: timed('candidate') }
    }

    const candidate = timed('candidate')

    return { reference: timed('reference'), candidate }
  }

const requestInput = (pending: ReadonlyArray<PendingInput>, active: RunId | undefined) => {
  const [first] = pending

  return pending.filter(
    (entry) => entry.delivery === 'Interrupt' || (active === undefined && entry === first),
  )
}

const modelFor = (session: Session, { window, imageInput }: Configuration) => {
  const { modelId: id } = session.history

  return imageInput
    ? {
        id,
        contextWindow: window,
        imageInput,
        imageRequestByteLimit: session.imageRequestByteLimit,
      }
    : { id, contextWindow: window, imageInput }
}

const appendCompaction = (
  planned: ReadonlyArray<ThreadEvent>,
  compaction: Extract<ThreadEvent, { _tag: 'HistoryCompacted' }> | undefined,
) => compaction && [...planned, compaction]

const evaluateConfiguration = (
  session: Session,
  step: Step,
  where: Point | undefined,
  { planned, current, runId, withheld }: Prepared,
  configuration: Configuration,
) => {
  const model = modelFor(session, configuration)
  const { systemPrompt } = session.history
  const { tools, fileOperations } = session.toolSet
  const request = (side: Side) => ({ events: planned[side], model, systemPrompt, tools })

  const estimate = step('estimateContext', ({ compaction }, side) =>
    compaction.estimateContext(request(side), current[side]),
  )

  const plan = (reason: 'Trigger' | 'Overflow') =>
    step(`planCompaction.${reason}`, ({ compaction }, side) =>
      compaction.planCompaction(
        { ...request(side), runId: runId[side], fileOperations, reason },
        current[side],
      ),
    )

  const trigger = plan('Trigger')
  const overflow = plan('Overflow')

  const compacted = pairMap(trigger, (decision, side) => {
    const chosen = decision._tag === 'Some' ? decision : overflow[side]
    const sequence = (planned[side].at(-1)?.sequence ?? 0) + 1

    return appendCompaction(
      planned[side],
      chosen._tag === 'Some' ? { ...chosen.value, sequence, recordedAt: null } : undefined,
    )
  })

  const context =
    compacted.reference || compacted.candidate
      ? step('compactedContext', ({ projections }, side) => {
          const events = compacted[side]

          return events ? projections.modelContext(events) : current[side]
        })
      : current

  const projected = step('projectRequestInput', ({ attachments }, side) =>
    attachments.projectRequestInput(context[side], model, withheld[side]),
  )

  const messages = step('contextMessages', ({ projections }, side) =>
    projections.contextMessages(projected[side]),
  )

  if (where === undefined) {
    return
  }

  const at = { ...where, ...configuration }

  session.differences.compare(at, 'estimateContext', estimate)

  session.differences.compare(at, 'planCompaction.Trigger', trigger)

  session.differences.compare(at, 'planCompaction.Overflow', overflow)

  if (context !== current) {
    session.differences.compare(at, 'compactedContext', context)
  }

  session.differences.compare(at, 'messages', messages)

  session.coverage.record({
    planned: planned.reference,
    compacted: compacted.reference,
    context: context.reference,
    messages: messages.reference,
    decided: {
      Trigger: trigger.reference._tag === 'Some',
      Overflow: overflow.reference._tag === 'Some',
    },
  })
}

const compactedThrough = (events: ReadonlyArray<ThreadEvent>) =>
  events.findLast(({ _tag }) => _tag === 'HistoryCompacted')?.sequence ?? 0

const measuredInput = (
  events: ReadonlyArray<ThreadEvent>,
  context: ModelContext,
  modelId: string,
) => {
  const after = compactedThrough(events)

  const measured = events.findLast(
    (event): event is ResponseEnd =>
      event._tag === 'ResponseEnded' &&
      event.model === modelId &&
      event.sequence > after &&
      event.usage.input + event.usage.cacheRead + event.usage.cacheWrite > 0,
  )

  if (measured === undefined) {
    return undefined
  }

  const answered = context.tail.find(
    (entry) => entry._tag === 'Response' && entry.response.responseId === measured.responseId,
  )

  const until = answered?.sequence ?? measured.sequence

  return {
    events: events.filter(({ sequence }) => sequence < until),
    answered: answered?._tag === 'Response' ? [answered.response] : [],
  }
}

const imageConfigurations = (configurations: ReadonlyArray<Configuration>) =>
  [...Map.groupBy(configurations, ({ imageInput }) => imageInput).values()].flatMap((group) =>
    group.slice(0, 1),
  )

const evaluateMeasurement = (
  session: Session,
  step: Step,
  where: Point | undefined,
  { planned, current }: Prepared,
) => {
  const { modelId, systemPrompt } = session.history
  const { tools } = session.toolSet
  const input = pairMap(planned, (events, side) => measuredInput(events, current[side], modelId))

  const measured =
    input.reference || input.candidate
      ? step('measuredContext', ({ projections }, side) => {
          const events = input[side]?.events

          return events && projections.modelContext(events)
        })
      : undefined

  for (const configuration of imageConfigurations(session.configurations)) {
    const model = modelFor(session, configuration)

    const unmeasured = step('estimateContext.unmeasured', ({ compaction }, side) =>
      compaction.estimateContext(
        { events: planned[side], model: { ...model, id: unmeasuredModel }, systemPrompt, tools },
        current[side],
      ),
    )

    const sent =
      measured &&
      step('measuredMessages', ({ projections, attachments }, side) => {
        const context = measured[side]
        const prefix = input[side]

        return (
          context &&
          prefix && [
            ...projections.contextMessages(
              attachments.projectRequestInput(
                context,
                model,
                attachments.withheldThrough(prefix.events),
              ),
            ),
            ...prefix.answered,
          ]
        )
      })

    if (where === undefined) {
      continue
    }

    const at = { ...where, imageInput: configuration.imageInput }

    session.differences.compare(at, 'estimateContext.unmeasured', unmeasured)

    if (sent) {
      session.differences.compare(at, 'measuredMessages', sent)
    }
  }
}

export const evaluatePoint = (
  session: Session,
  point: Point,
  ordinal: number,
  stored: ReadonlyArray<ThreadEvent>,
  measured: boolean,
): Samples => {
  const samples: Samples = new Map()

  const step = makeStep(
    session.implementations,
    ordinal % 2 === 0 ? 'reference' : 'candidate',
    measured ? samples : undefined,
  )

  const pending = step('pendingInput', ({ projections }) => projections.pendingInput(stored))
  const active = step('projectThreadRun', ({ status }) => status.projectThreadRun(stored).runId)
  const runId = pairMap(active, (id) => id ?? syntheticRun)

  const planned = step('withAcceptedInput', ({ projections }, side) =>
    projections.withAcceptedInput(stored, requestInput(pending[side], active[side]), runId[side]),
  )

  const current = step('modelContext', ({ projections }, side) =>
    projections.modelContext(planned[side]),
  )

  const withheld = step('withheldThrough', ({ attachments }, side) =>
    attachments.withheldThrough(planned[side]),
  )

  const account = step('runAccount', ({ projections }, side) =>
    projections.runAccount(planned[side], runId[side]),
  )

  const required = step('requiredAccount', ({ projections }, side) =>
    projections.requiredAccount(planned[side], runId[side]),
  )

  const where = measured ? point : undefined

  if (where) {
    session.differences.compare(where, 'pendingInput', pending)

    session.differences.compare(where, 'runId', active)

    session.differences.compare(
      where,
      'acceptedInput',
      pairMap(planned, (events) => events.slice(stored.length)),
    )

    session.differences.compare(where, 'context', current)

    session.differences.compare(where, 'withheldThrough', withheld)

    session.differences.compare(where, 'runAccount', account)

    session.differences.compare(where, 'requiredAccount', required)

    session.coverage.recordPoint({
      planned: planned.reference,
      context: current.reference,
      pending: pending.reference,
      active: active.reference !== undefined,
      account: account.reference._tag === 'Some',
      required: required.reference !== undefined,
      withheld: withheld.reference,
    })
  }

  evaluateOperations(
    { session: session.operational, step, differences: session.differences, where },
    { where, ordinal, stored, planned, runId },
  )

  const prepared = { planned, current, runId, withheld }

  evaluateMeasurement(session, step, where, prepared)

  for (const configuration of session.configurations) {
    evaluateConfiguration(session, step, where, prepared, configuration)
  }

  return samples
}
