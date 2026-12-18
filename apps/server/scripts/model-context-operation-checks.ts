import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Struct } from 'effect'

import type { OperationFacts } from './model-context-operation-facts.ts'
import type { OperationFunctions, OperationName } from './model-context-operations.ts'

export type EventSource = 'stored' | 'planned'

type CheckInput = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly facts: OperationFacts
}

type CheckSpec<K extends OperationName, A> = {
  readonly uses: K
  readonly sources: ReadonlyArray<EventSource>
  readonly run: (operation: NonNullable<Partial<OperationFunctions>[K]>, input: CheckInput) => A
  readonly covers?: (output: A) => ReadonlyArray<string>
}

type CheckOutcome = { readonly value: unknown; readonly flags: () => ReadonlyArray<string> }

type OperationCheck = {
  readonly name: OperationName
  readonly sources: ReadonlyArray<EventSource>
  readonly run: (
    functions: Partial<OperationFunctions>,
    input: CheckInput,
  ) => CheckOutcome | undefined
}

const check = <K extends OperationName, A>(spec: CheckSpec<K, A>): OperationCheck => ({
  name: spec.uses,
  sources: spec.sources,
  run: (functions, input) => {
    const operation = functions[spec.uses]

    if (operation === undefined) {
      return undefined
    }

    const value = spec.run(operation, input)

    return { value, flags: () => spec.covers?.(value) ?? [] }
  },
})

const both: ReadonlyArray<EventSource> = ['stored', 'planned']

const stored: ReadonlyArray<EventSource> = ['stored']

const perRun = <A>(runs: OperationFacts['runs'], apply: (runId: RunId) => A) =>
  runs.map(([role, runId]) => [role, runId, apply(runId)] as const)

const flagWhen = (flag: string, reached: boolean) => (reached ? [flag] : [])

const nonEmpty = (flag: string) => (values: ReadonlyArray<unknown>) =>
  flagWhen(flag, values.length > 0)

const anyRun =
  (flag: string, reached: (value: unknown) => boolean) =>
  (values: ReadonlyArray<readonly [string, RunId, unknown]>) =>
    flagWhen(
      flag,
      values.some(([, , value]) => reached(value)),
    )

const present = (value: unknown) =>
  value !== undefined && (!Array.isArray(value) || value.length > 0)

const projectionChecks = [
  check({
    uses: 'pendingInput',
    sources: both,
    run: (pendingInput, { events }) => pendingInput(events),
    covers: nonEmpty('pendingInput'),
  }),
  check({
    uses: 'isQueuedInput',
    sources: both,
    run: (isQueuedInput, { events, facts }) =>
      facts.queued.map((inputId) => [inputId, isQueuedInput(events, inputId)] as const),
    covers: (values) =>
      flagWhen(
        'queuedInput',
        values.some(([, queued]) => queued),
      ),
  }),
  check({
    uses: 'submittedInput',
    sources: stored,
    run: (submittedInput, { events, facts }) =>
      facts.submitted.map((inputId) => [inputId, submittedInput(events, inputId)] as const),
    covers: (values) =>
      flagWhen(
        'submittedInput',
        values.some(([, event]) => event !== undefined),
      ),
  }),
  check({
    uses: 'runBindings',
    sources: both,
    run: (runBindings, { events, facts }) =>
      perRun(facts.runs, (runId) => runBindings(events, runId)),
    covers: anyRun('runBindings', present),
  }),
  check({
    uses: 'runAccount',
    sources: both,
    run: (runAccount, { events, facts }) =>
      perRun(facts.runs, (runId) => runAccount(events, runId)),
  }),
  check({
    uses: 'requiredAccount',
    sources: both,
    run: (requiredAccount, { events, facts }) =>
      perRun(facts.runs, (runId) => requiredAccount(events, runId)),
    covers: anyRun('requiredAccount', present),
  }),
  check({
    uses: 'recoveryEvents',
    sources: both,
    run: (recoveryEvents, { events }) => recoveryEvents(events),
    covers: nonEmpty('recoveryEvents'),
  }),
  check({
    uses: 'recoverCells',
    sources: stored,
    run: (recoverCells, { events }) => recoverCells(events),
    covers: nonEmpty('recoverCells'),
  }),
  check({
    uses: 'replayDecision',
    sources: both,
    run: (replayDecision, { events, facts }) =>
      facts.last === undefined ? undefined : replayDecision(events, facts.last),
    covers: (decision) => flagWhen(`replayDecision${decision ?? 'None'}`, true),
  }),
]

const statusChecks = [
  check({
    uses: 'projectThreadRun',
    sources: both,
    run: (projectThreadRun, { events }) => projectThreadRun(events),
    covers: (run) => flagWhen('runFailure', run.failure !== undefined),
  }),
  check({
    uses: 'projectPendingQuestion',
    sources: both,
    run: (projectPendingQuestion, { events }) => projectPendingQuestion(events),
    covers: (question) => flagWhen('pendingQuestion', question !== undefined),
  }),
  check({
    uses: 'projectRunTasks',
    sources: both,
    run: (projectRunTasks, { events, facts }) => [
      projectRunTasks(events, facts.active),
      ...(facts.last === facts.active ? [] : [projectRunTasks(events, facts.last)]),
    ],
    covers: (tasks) =>
      flagWhen(
        'closedTasks',
        tasks.some(({ closed }) => closed.length > 0),
      ),
  }),
  check({
    uses: 'projectOpenTasks',
    sources: both,
    run: (projectOpenTasks, { events }) => projectOpenTasks(events),
    covers: nonEmpty('openTasks'),
  }),
  check({
    uses: 'projectPendingCalls',
    sources: both,
    run: (projectPendingCalls, { events }) => projectPendingCalls(events),
    covers: nonEmpty('pendingWorkerCalls'),
  }),
  check({
    uses: 'latestResponseSequence',
    sources: stored,
    run: (latestResponseSequence, { events, facts }) =>
      perRun(facts.runs, (runId) => latestResponseSequence(events, runId)),
  }),
  check({
    uses: 'delegatedWorkers',
    sources: stored,
    run: (delegatedWorkers, { events }) => delegatedWorkers(events),
    covers: nonEmpty('delegatedWorkers'),
  }),
]

const delegationChecks = [
  check({
    uses: 'taskContinuation',
    sources: both,
    run: (taskContinuation, { events }) => taskContinuation(events),
    covers: (continuation) => flagWhen(`taskContinuation${continuation}`, true),
  }),
  check({
    uses: 'projectStoppedTasks',
    sources: both,
    run: (projectStoppedTasks, { events, facts }) =>
      facts.last === undefined ? [] : projectStoppedTasks(events, facts.last),
    covers: nonEmpty('stoppedTasks'),
  }),
  check({
    uses: 'closeOpenTasks',
    sources: both,
    run: (closeOpenTasks, { events, facts }) =>
      facts.last === undefined ? [] : closeOpenTasks(events, facts.last),
    covers: nonEmpty('closedOpenTasks'),
  }),
  check({
    uses: 'projectStaleWork',
    sources: both,
    run: (projectStaleWork, { events, facts }) => projectStaleWork(events, facts.live),
    covers: ({ run, inputs }) => [
      ...flagWhen('staleRun', run !== undefined),
      ...flagWhen('staleInputs', inputs.length > 0),
    ],
  }),
]

const collectionChecks = [
  check({
    uses: 'cellInventory',
    sources: stored,
    run: (cellInventory, { events }) => {
      const { running, uncollected } = cellInventory(events)

      return {
        running: [...running],
        uncollected: Array.from(uncollected, ([id, cell]) => [
          id,
          Struct.omit(cell, ['toolCallId']),
        ]),
      }
    },
    covers: ({ running, uncollected }) => [
      ...flagWhen('runningCells', running.length > 0),
      ...flagWhen('uncollectedCells', uncollected.length > 0),
    ],
  }),
  check({
    uses: 'toolProgress',
    sources: stored,
    run: (toolProgress, { events }) => [...toolProgress(events)],
    covers: (calls) =>
      flagWhen(
        'startedCalls',
        calls.some(([, call]) => call._tag === 'ToolCallStarted'),
      ),
  }),
  check({
    uses: 'retainedSessions',
    sources: stored,
    run: (retainedSessions, { events }) => [...retainedSessions(events)],
    covers: (sessions) =>
      flagWhen(
        'retainedSessions',
        sessions.some(([, ids]) => ids.length > 0),
      ),
  }),
  check({
    uses: 'withheldThrough',
    sources: stored,
    run: (withheldThrough, { events }) => withheldThrough(events),
  }),
  check({
    uses: 'openCommandSessions',
    sources: stored,
    run: (openCommandSessions, { events }) => [...openCommandSessions(events)],
    covers: nonEmpty('openCommandSessions'),
  }),
]

export const operationChecks: ReadonlyArray<OperationCheck> = [
  ...projectionChecks,
  ...statusChecks,
  ...delegationChecks,
  ...collectionChecks,
]
