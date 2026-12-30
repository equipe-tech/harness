import { lastAssistantText } from '@harness/agent-loop/task-delegation'
import { projectPendingQuestion, projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadId } from '@harness/contracts/ids'
import { BoardPlan } from '@harness/contracts/thread-board'
import type { BoardWorker, CommandIntent, ThreadBoard } from '@harness/contracts/thread-board'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Schema, Stream } from 'effect'

import { boardToolName } from './board-tool.ts'
import { pace } from './thread-changes.ts'
import type { ThreadChanges } from './thread-changes.ts'
import { clipTarget, describeToolCall, outlinedPatch } from './tool-step.ts'
import type { WorkspaceReader } from './workspace.ts'

type ScriptedCall = NestedToolCall & { readonly completed: boolean }

const decodePlan = Schema.decodeUnknownOption(BoardPlan)

const scriptedCalls = (events: ReadonlyArray<ThreadEvent>) => {
  const calls = new Map<string, ScriptedCall>()

  for (const event of events) {
    if (event._tag === 'ToolCallStarted' && event.nested) {
      calls.set(JSON.stringify([event.runId, event.toolCallId]), {
        ...event.nested,
        completed: false,
      })
    }

    if (event._tag === 'ToolCallFinished' && event.outcome._tag === 'Completed') {
      const key = JSON.stringify([event.runId, event.toolCallId])
      const call = calls.get(key)

      if (call) {
        calls.set(key, { ...call, completed: true })
      }
    }
  }

  return [...calls.values()]
}

export const projectPlan = (events: ReadonlyArray<ThreadEvent>) =>
  Option.getOrNull(
    decodePlan(
      scriptedCalls(events).findLast(({ name, completed }) => name === boardToolName && completed)
        ?.arguments,
    ),
  )

const editTotals = (calls: ReadonlyArray<ScriptedCall>) => {
  const outlines = calls.flatMap((call) =>
    call.name === 'apply_patch' && call.completed
      ? Option.toArray(outlinedPatch(call.arguments))
      : [],
  )

  return {
    files: new Set(outlines.flatMap(({ paths }) => paths)).size,
    added: outlines.reduce((total, { lines }) => total + (lines?.added ?? 0), 0),
    removed: outlines.reduce((total, { lines }) => total + (lines?.removed ?? 0), 0),
  }
}

const runner = String.raw`\b(?:bun|npm|pnpm|yarn|deno|cargo|go|make)\s+(?:run\s+)?`

const commandIntents: ReadonlyArray<readonly [RegExp, CommandIntent]> = [
  [/\bgit\b[^|;&]*\spush\b/u, 'Push'],
  [/\bgit\b[^|;&]*\scommit\b/u, 'Commit'],
  [new RegExp(String.raw`${runner}test\b|\b(?:vitest|jest|pytest)\b`, 'u'), 'Test'],
  [new RegExp(String.raw`${runner}(?:lint|check|verify|typecheck|clippy)\b|\btsc\b`, 'u'), 'Check'],
  [new RegExp(String.raw`${runner}build\b`, 'u'), 'Build'],
  [new RegExp(String.raw`${runner}(?:install|add)\b`, 'u'), 'Install'],
]

const decodeCommand = Schema.decodeUnknownOption(Schema.Struct({ cmd: Schema.String }))

const commandIntent = ({ name, arguments: input }: ScriptedCall) => {
  const command = name === 'exec_command' ? Option.getOrUndefined(decodeCommand(input)) : undefined

  return command && commandIntents.find(([pattern]) => pattern.test(command.cmd))?.[1]
}

const currentStep = (call: ScriptedCall) => {
  const { kind, target } = describeToolCall(call.name, call.arguments)
  const intent = commandIntent(call)

  return { kind, target, ...(intent && { intent }) }
}

const reportLine = (events: ReadonlyArray<ThreadEvent>) => {
  const { lastRunId } = projectThreadRun(events)
  const text = lastRunId === undefined ? undefined : lastAssistantText(events, lastRunId)

  return clipTarget(text?.split('\n').find((line) => line.trim() !== '') ?? '')
}

export const projectBoardWorker = (
  id: ThreadId,
  status: ThreadSummary['status'],
  events: ReadonlyArray<ThreadEvent>,
): BoardWorker => {
  const calls = scriptedCalls(events)
  const latest = status === 'Running' ? calls.at(-1) : undefined
  const question = status === 'Waiting' ? projectPendingQuestion(events)?.questions[0] : undefined
  const report = status === 'Done' || status === 'Idle' ? reportLine(events) : ''

  return {
    id,
    ...editTotals(calls),
    ...(latest && { step: currentStep(latest) }),
    ...(question && { question: question.question }),
    ...(report && { report }),
  }
}

type Reader = Pick<WorkspaceReader['Service'], 'readWorkspace'> & {
  readonly readThread: (
    id: ThreadId,
  ) => Effect.Effect<{ readonly events: ReadonlyArray<ThreadEvent> }, WorkspaceError>
}

const latestRead = <A>(
  reader: Reader,
  project: (thread: ThreadSummary, events: ReadonlyArray<ThreadEvent>) => A,
) => {
  const saved = new Map<ThreadId, { readonly revision: string; readonly value: A }>()

  return (thread: ThreadSummary) =>
    Effect.gen(function* () {
      const revision = `${thread.status}:${thread.lifecycleSequence}:${thread.lastActivityAt}`
      const known = saved.get(thread.id)

      if (known?.revision === revision) {
        return known.value
      }

      const { events } = yield* reader.readThread(thread.id)
      const value = project(thread, events)

      saved.set(thread.id, { revision, value })

      return value
    })
}

const readBoard = (reader: Reader, id: ThreadId) => {
  const plan = latestRead(reader, (_thread, events) => projectPlan(events))

  const worker = latestRead(reader, (thread, events) =>
    projectBoardWorker(thread.id, thread.status, events),
  )

  return Effect.gen(function* () {
    const { threads } = yield* reader.readWorkspace()
    const coordinator = threads.find((thread) => thread.id === id)

    const workers = threads.filter(
      (thread) => thread.coordinator === id && thread.sideChat === undefined,
    )

    return {
      id,
      plan: coordinator ? yield* plan(coordinator) : null,
      workers: yield* Effect.forEach(workers, worker, { concurrency: 4 }),
    } satisfies ThreadBoard
  })
}

export const watchBoard = (
  reader: Reader,
  changes: Pick<ThreadChanges, 'subscribeWorkspace'>,
  id: ThreadId,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inbox = yield* changes.subscribeWorkspace(() => false)
      const budget = pace(yield* Clock.Clock, 1_000_000_000n)
      const read = readBoard(reader, id)

      inbox.wake('Interactive')

      return Stream.fromEffectRepeat(
        Effect.gen(function* () {
          yield* inbox.takeAfter(() => budget.remaining())

          budget.mark()

          return yield* read
        }),
      ).pipe(Stream.changes)
    }),
  )
