import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { attachmentWithholdingNotice } from '@harness/contracts/input-attachment'
import type { RunFailure, ThreadEvent } from '@harness/contracts/thread-event'
import type {
  PendingQuestion,
  ThreadDetail,
  ThreadOutput,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Clock, Deferred, Effect, Exit, Fiber, Option, Stream } from 'effect'
import type { RpcClientError } from 'effect/rpc/RpcClientError'

import { ServerClient, threadErrorMessage } from './server-client.ts'
import { terminalInline } from './terminal-inline.ts'
import { makeWriter, reportError, writeStatus } from './terminal-output.ts'
import { teamQuestionPlace } from './thread-reply.ts'
import { makeTimeline } from './timeline.ts'
import type { TimelineWriter } from './timeline.ts'

export type ThreadSession = {
  readonly id: ThreadId
  readonly cwd: string | undefined
  readonly after: number
  readonly inputId: InputId | undefined
  readonly runId: RunId | undefined
}

const signIn =
  'Sign in with `bun run packages/provider-codex/scripts/sign-in.ts sign-in` from the Harness checkout.'

const reportFailure = ({ reason, message }: RunFailure, { line }: TimelineWriter) => {
  reportError(message, line)

  if (reason === 'SignedOut') {
    line(signIn)
  }
}

const failureOf = (event: ThreadEvent): RunFailure | undefined => {
  if (event._tag === 'RunPaused') {
    return event
  }

  return event._tag === 'RunEnded' ? event.failure : undefined
}

const makeProgress = (runId: RunId | undefined) => {
  const usage = { responses: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const started = Deferred.makeUnsafe<void>()
  let outputs = 0
  let endSequence: number | undefined
  let currentRun = runId

  if (runId !== undefined) {
    Deferred.doneUnsafe(started, Effect.void)
  }

  return {
    usage,
    started: Deferred.await(started),
    get outputs() {
      return outputs
    },
    get endSequence() {
      return endSequence
    },
    get runId() {
      return currentRun
    },
    count: () => {
      outputs += 1
    },
    record: (event: ThreadEvent) => {
      if ('runId' in event) {
        currentRun = event.runId

        Deferred.doneUnsafe(started, Effect.void)
      }

      if (event._tag === 'RunEnded' || event._tag === 'RunCancelled') {
        endSequence = event.sequence
      }

      if (event._tag === 'ResponseEnded') {
        usage.responses += 1

        usage.input += event.usage.input

        usage.output += event.usage.output

        usage.cacheRead += event.usage.cacheRead

        usage.cacheWrite += event.usage.cacheWrite
      }
    },
  }
}

const writePrompts = ({ questions, team }: PendingQuestion, line: TimelineWriter['line']) => {
  for (const { question, field, options } of questions) {
    line(`Question: ${terminalInline(question)}`)

    if (team !== undefined) {
      continue
    }

    if (field === 'MultipleChoice') {
      line('  Choose any that apply.')
    }

    for (const { label, description } of options) {
      line(`  - ${terminalInline(description === undefined ? label : `${label}: ${description}`)}`)
    }
  }
}

const writeQuestion = (
  detail: Pick<ThreadDetail, 'pendingQuestion' | 'coordinator' | 'sideChat'> | undefined,
  line: TimelineWriter['line'],
) => {
  const question = detail?.pendingQuestion

  if (!question) {
    return undefined
  }

  writePrompts(question, line)

  if (question.team !== undefined) {
    line(`Respond ${teamQuestionPlace}`)

    return 'App'
  }

  if (question.questions.length > 1) {
    line('Answer every question in one reply.')
  }

  if (detail.coordinator === undefined || detail.sideChat !== undefined) {
    return 'User'
  }

  line(`The coordinator answers this question: harness --thread ${detail.coordinator}`)

  return 'Coordinator'
}

const reportLostThread = Effect.fnUntraced(function* (
  followed: Exit.Exit<void, WorkspaceError | RpcClientError>,
  cwd: string | undefined,
  writer: TimelineWriter,
) {
  const error = Exit.findErrorOption(followed)

  if (Option.isSome(error)) {
    reportError(
      error.value._tag === 'WorkspaceError'
        ? yield* threadErrorMessage(error.value, cwd)
        : 'Lost the connection to the Harness server.',
      writer.line,
    )
  }

  return undefined
})

const summary = (
  id: ThreadId,
  waiting: boolean,
  { responses, input, output, cacheRead, cacheWrite }: ReturnType<typeof makeProgress>['usage'],
  elapsed: number,
) =>
  `Thread ${id} | Resume: harness --thread ${id}${waiting ? ' "answer"' : ''} | Responses: ${responses} | Tokens: input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite} | Wall time: ${elapsed.toFixed(2)}s`

const latestReports = (timeline: ThreadDetail['timeline']) => {
  const messages = timeline.filter((entry) => entry._tag === 'Message')

  return messages.slice(messages.findLastIndex(({ report }) => !report) + 1)
}

const writeSavedReports = Effect.fnUntraced(function* (id: ThreadId, writer: TimelineWriter) {
  const server = yield* ServerClient
  const detail = yield* server.GetThread({ id }).pipe(Effect.orElseSucceed(() => undefined))

  if (detail === undefined) {
    return undefined
  }

  const reports = latestReports(detail.timeline)

  if (reports.length === 0) {
    return undefined
  }

  writer.text(reports.map(({ text }) => text).join('\n\n'))

  const continued = detail.timeline.findLast(({ _tag }) => _tag === 'RunContinued')?.sequence ?? 0
  const answersLatestRun = reports.some(({ final, sequence }) => final && sequence > continued)

  return answersLatestRun && detail.alert?.kind === 'Done' ? detail.alert.sequence : undefined
})

export const followThread = Effect.fnUntraced(function* (
  { id, cwd, after, inputId, runId }: ThreadSession,
  interrupted: Deferred.Deferred<void>,
) {
  const server = yield* ServerClient
  const terminal = process.stdout.isTTY === true
  const writer = makeWriter(terminal)
  const clock = yield* Clock.Clock
  const started = yield* Clock.monotonicTimeNanos
  const now = () => clock.currentTimeMillisUnsafe()
  const render = makeTimeline(writer, now, { streamDeltas: terminal })
  const progress = makeProgress(runId)

  if (cwd !== undefined) {
    writeStatus(`Thread ${id} in ${terminalInline(cwd)}`)
  }

  const withheld = (sequence: number) =>
    server.GetThread({ id }).pipe(
      Effect.map(({ timeline }) =>
        timeline.flatMap((entry) =>
          entry._tag === 'AttachmentsWithheld' && entry.sequence === sequence ? entry.names : [],
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((names) => writer.line(terminalInline(attachmentWithholdingNotice(names)))),
    )

  const observe = (output: ThreadOutput) => {
    progress.count()

    if (output._tag === 'TextDelta') {
      return Effect.sync(() => render(output))
    }

    const { event } = output

    progress.record(event)

    if (event._tag === 'AttachmentsWithheld') {
      return withheld(event.sequence)
    }

    return Effect.sync(() => {
      const failure = failureOf(event)

      render(output)

      if (failure) {
        reportFailure(failure, writer)
      }
    })
  }

  const cancel = (following: Fiber.Fiber<void, WorkspaceError | RpcClientError>) =>
    Effect.gen(function* () {
      if (inputId !== undefined) {
        return yield* server.CancelThreadInput({ id, inputId })
      }

      yield* Effect.raceFirst(progress.started, Fiber.await(following))

      if (progress.runId !== undefined) {
        yield* server.CancelThreadRun({ id, runId: progress.runId })
      }
    }).pipe(
      Effect.as(true),
      Effect.catch(() =>
        Effect.sync(() => {
          reportError(
            'Could not cancel the run: the Harness server did not record the cancellation.',
            writer.line,
          )

          return false
        }),
      ),
    )

  const following = yield* server
    .FollowThread({ id, after, resume: inputId === undefined })
    .pipe(Stream.runForEach(observe), Effect.forkChild({ startImmediately: true }))

  yield* Effect.raceFirst(Fiber.await(following), Deferred.await(interrupted))

  if ((yield* Deferred.isDone(interrupted)) && !(yield* cancel(following))) {
    yield* Fiber.interrupt(following)
  }

  const followed = yield* Fiber.await(following)

  const detail = Exit.isSuccess(followed)
    ? yield* server.GetThreadSession({ id }).pipe(Effect.orElseSucceed(() => undefined))
    : yield* reportLostThread(followed, cwd, writer)

  const asked = writeQuestion(detail, writer.line)
  let readSequence = progress.endSequence

  if (
    Exit.isSuccess(followed) &&
    inputId === undefined &&
    progress.outputs === 0 &&
    asked === undefined
  ) {
    readSequence = yield* writeSavedReports(id, writer)

    writer.line('Nothing to run. Supply a prompt to continue this thread.')
  }

  const elapsed = Number((yield* Clock.monotonicTimeNanos) - started) / 1e9

  writer.line(summary(id, asked === 'User', progress.usage, elapsed))

  if (readSequence !== undefined) {
    yield* server.MarkThreadRead({ id, sequence: readSequence })
  }
})
