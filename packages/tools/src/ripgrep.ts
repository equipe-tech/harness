import { stat } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { fileErrorMessage } from './file-error.ts'
import { resolveRipgrepBinary } from './ripgrep-binary.ts'

const ignoreFlags = [
  '--no-config',
  '--hidden',
  '--path-separator',
  '/',
  '--glob',
  '!**/.git',
  '--glob',
  '!**/.git/**',
]

export const ripgrepPathArgument = Schema.optionalKey(
  Schema.NonEmptyString.annotate({
    description: 'Relative or absolute search path. Defaults to the working directory.',
  }),
)

export const resultLimitArgument = Schema.optionalKey(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)).annotate({
    description: 'Maximum results to show. Defaults to 100.',
  }),
)

export const ripgrepGlobFlags = (glob: string | undefined) =>
  glob === undefined ? [] : ['--glob', glob.replace(/^(!?)(?:\.\/)+/, '$1')]

export const resolveRipgrepTarget = Effect.fnUntraced(function* (
  workingDirectory: string,
  path: string = '.',
) {
  const absolute = resolve(workingDirectory, path)

  if (absolute.split(sep).includes('.git')) {
    return yield* new ToolFailure({ message: 'Search tools do not scan .git metadata.' })
  }

  const info = yield* Effect.tryPromise({
    try: () => stat(absolute),
    catch: (error) =>
      new ToolFailure({ message: `Cannot search ${path}: ${fileErrorMessage(error)}` }),
  })

  return info.isDirectory()
    ? { cwd: absolute, path: '.' }
    : { cwd: dirname(absolute), path: absolute }
})

export const relativeRipgrepPath = (workingDirectory: string, cwd: string, path: string) =>
  relative(workingDirectory, resolve(cwd, path)).split(sep).join('/')

export const formatRipgrepPath = (path: string) =>
  /\r|\n/.test(path) ? JSON.stringify(path) : path

type RipgrepTarget = Effect.Success<ReturnType<typeof resolveRipgrepTarget>>

export type Ripgrep = <A>(
  target: RipgrepTarget,
  flags: ReadonlyArray<string>,
  consume: (stdout: Stream.Stream<string, ToolFailure>) => Effect.Effect<A, ToolFailure>,
) => Effect.Effect<A, ToolFailure>

export const makeRipgrep = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const binary = yield* Effect.cached(resolveRipgrepBinary)

  const run: Ripgrep = Effect.fnUntraced(
    function* (target, flags, consume) {
      const rg = yield* binary

      const child = yield* spawner.spawn(
        ChildProcess.make(rg, [...flags, ...ignoreFlags, '--', target.path], {
          cwd: target.cwd,
          stdin: 'ignore',
          detached: false,
          killSignal: 'SIGKILL',
        }),
      )

      const { output, stderr } = yield* Effect.all(
        {
          output: consume(
            child.stdout.pipe(
              Stream.decodeText(),
              Stream.mapError(
                (error) =>
                  new ToolFailure({
                    message: `Cannot read ripgrep output (${error.reason._tag}).`,
                  }),
              ),
            ),
          ),
          stderr: child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => '',
              (text, chunk) => (text + chunk).slice(0, 2048),
            ),
          ),
        },
        { concurrency: 2 },
      )

      const code = yield* child.exitCode

      if (code !== 0 && code !== 1) {
        return yield* new ToolFailure({
          message: `ripgrep: ${stderr.trim() || `exit code ${code}`}`,
        })
      }

      return output
    },
    Effect.scoped,
    Effect.catchTag('PlatformError', (error) =>
      Effect.fail(new ToolFailure({ message: `Cannot run ripgrep (${error.reason._tag}).` })),
    ),
  )

  return run
})
