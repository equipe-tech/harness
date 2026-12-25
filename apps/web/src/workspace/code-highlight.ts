import {
  Clock,
  Context,
  Duration,
  Effect,
  Equal,
  Fiber,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import { Mount } from 'effect/ui'

import { makeWorkerConnection, WorkerUnavailable } from '../worker-connection.ts'
import type { RequestWorker } from '../worker-connection.ts'
import type { ColoredCode, HighlightInput } from './code-colors.ts'
import { finishedCode, finishedSources, forgetOutgrown, rememberCode } from './colored-code.ts'

const workerPath = '/highlight-worker.js'

const pauseAfterFailure = Duration.seconds(30)

const nextAttempts = Schedule.exponential(pauseAfterFailure).pipe(Schedule.upTo({ times: 4 }))

const isRuns = Schema.is(Schema.Array(Schema.instanceOf(Uint32Array)))

type CodeRequester = {
  readonly owner: symbol
  readonly newest: Effect.Effect<Option.Option<HighlightInput>>
}

export const makeCodeHighlighter = (start: () => RequestWorker<HighlightInput>) => {
  const request = makeWorkerConnection(start, isRuns)
  const turn = Semaphore.makeUnsafe(1)
  let retryAt = 0n

  const tokenize = ({ language, sources }: HighlightInput, owner: symbol) =>
    Effect.gen(function* () {
      if ((yield* Clock.monotonicTimeNanos) < retryAt) {
        return yield* new WorkerUnavailable()
      }

      const codes = new Map(
        sources.map((source) => [source, finishedCode(language, source, owner)] as const),
      )

      const missing = [...codes].flatMap(([source, code]) => (code === undefined ? [source] : []))

      const replies = yield* request({ language, sources: missing }).pipe(
        Effect.tapErrorTag('WorkerUnavailable', () =>
          Effect.map(Clock.monotonicTimeNanos, (now) => {
            retryAt = now + Duration.toNanosUnsafe(pauseAfterFailure)
          }),
        ),
      )

      for (const [index, source] of missing.entries()) {
        const runs = replies[index]

        if (runs === undefined) {
          return undefined
        }

        const code = { language, source, runs }

        codes.set(source, code)

        rememberCode(code, owner)
      }

      return sources.flatMap((source) => codes.get(source) ?? [])
    })

  return (
    input: HighlightInput,
    { owner, newest }: CodeRequester = {
      owner: Symbol('block'),
      newest: Effect.succeedSome(input),
    },
  ) => {
    const colors = (current: HighlightInput) => {
      const finished = finishedSources(current, owner)

      return finished === undefined ? tokenize(current, owner) : Effect.succeed(finished)
    }

    return Effect.suspend(() => {
      const finished = finishedSources(input, owner)

      if (finished !== undefined) {
        return Effect.succeed(finished)
      }

      return Effect.uninterruptibleMask((restore) =>
        restore(Semaphore.take(turn, 1)).pipe(
          Effect.andThen(
            newest.pipe(
              Effect.flatMap(Option.match({ onNone: () => Effect.undefined, onSome: colors })),
              Effect.ensuring(Semaphore.release(turn, 1)),
              Effect.forkDetach,
            ),
          ),
          Effect.flatMap((job) => restore(Fiber.join(job))),
        ),
      )
    })
  }
}

export const CodeHighlighter = Context.Reference('web/CodeHighlighter', {
  defaultValue: () => {
    let starts = 0

    return makeCodeHighlighter(
      () => new Worker(`${workerPath}?start=${(starts += 1)}`, { type: 'module' }),
    )
  },
})

const isHeld = (node: Node) => {
  const selection = node.ownerDocument?.getSelection()

  return (
    selection?.isCollapsed === false &&
    (node.contains(selection.anchorNode) || node.contains(selection.focusNode))
  )
}

const selectionReleased = (node: Node) =>
  Effect.callback<void>((resume) => {
    if (!isHeld(node)) {
      return resume(Effect.void)
    }

    const stop = () => document.removeEventListener('selectionchange', changed)

    const changed = () => {
      if (!isHeld(node)) {
        stop()

        resume(Effect.void)
      }
    }

    document.addEventListener('selectionchange', changed)

    return Effect.sync(stop)
  })

export const ColoredSources = Schema.Array(
  Schema.Struct({
    language: Schema.String,
    source: Schema.String,
    runs: Schema.instanceOf(Uint32Array),
  }),
)

const CodeArgs = Schema.Struct({
  language: Schema.NullOr(Schema.String),
  sources: Schema.Array(Schema.String),
})

type CodeArgs = typeof CodeArgs.Type

export const blockColors = (
  highlight: ReturnType<typeof makeCodeHighlighter>,
  owner: symbol,
  changes: Stream.Stream<CodeArgs>,
) => {
  const newest = Stream.runHead(changes).pipe(
    Effect.map(
      Option.flatMap(({ language, sources }) =>
        language === null ? Option.none() : Option.some({ language, sources }),
      ),
    ),
  )

  return changes.pipe(
    Stream.mapEffect(({ language, sources }) => {
      if (language === null) {
        return Effect.undefined
      }

      const input = { language, sources }
      const colors = highlight(input, { owner, newest })

      const edited = changes.pipe(
        Stream.filter((current) => !Equal.equals(current, input)),
        Stream.runHead,
        Effect.as(undefined),
      )

      return colors.pipe(
        Effect.catch(() =>
          colors.pipe(
            Effect.retry(nextAttempts),
            Effect.delay(pauseAfterFailure),
            Effect.orElseSucceed(() => undefined),
            Effect.raceFirst(edited),
          ),
        ),
      )
    }),
    Stream.filter((colored) => colored !== undefined),
  )
}

export const HighlightCode = Mount.makeStream(
  'HighlightCode',
  { args: CodeArgs.fields },
  (node: Node, _initial, changes) =>
    Stream.unwrap(
      Effect.map(CodeHighlighter, (highlight) => {
        let previous: ReadonlyArray<ColoredCode> = []

        const owner = Symbol('block')

        return blockColors(highlight, owner, changes).pipe(
          Stream.tap((colored) => {
            for (const [index, code] of previous.entries()) {
              const current = colored[index]

              if (current !== undefined) {
                forgetOutgrown(code, current, owner)
              }
            }

            previous = colored

            return selectionReleased(node)
          }),
        )
      }),
    ),
)
