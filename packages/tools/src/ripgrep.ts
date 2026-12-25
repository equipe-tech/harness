import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect, FileSystem, Schema, Stream } from 'effect'
import type { PlatformError } from 'effect/PlatformError'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { fileErrorMessage } from './file-error.ts'
import { readVerifiedRipgrepPath } from './ripgrep-binary.ts'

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

const isGitMetadata = (path: string) => path.toLowerCase().split(sep).includes('.git')

const gitMetadataFailure = new ToolFailure({ message: 'Search tools do not scan .git metadata.' })

const resolveRipgrepTarget = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  workingDirectory: string,
  path: string = '.',
) {
  const absolute = resolve(workingDirectory, path)

  const pathFailure = (error: PlatformError) => {
    const { reason } = error
    const detail = fileErrorMessage(reason.cause ?? error)

    const message =
      reason.method === 'realPath' && 'syscall' in reason && reason.syscall === 'lstat'
        ? detail.replace(", lstat '", ", realpath '")
        : detail

    return new ToolFailure({ message: `Cannot search ${path}: ${message}` })
  }

  if (isGitMetadata(absolute)) {
    return yield* gitMetadataFailure
  }

  const canonical = yield* fs.realPath(absolute).pipe(Effect.mapError(pathFailure))

  if (isGitMetadata(canonical)) {
    return yield* gitMetadataFailure
  }

  const info = yield* fs.stat(canonical).pipe(Effect.mapError(pathFailure))

  const display = (absolutePath: string) =>
    relative(workingDirectory, absolutePath).split(sep).join('/')

  if (info.type === 'Directory') {
    const directory = display(absolute)
    const prefix = directory ? `${directory}/` : ''
    const scoped = !isAbsolute(directory) && !prefix.startsWith('../')

    return {
      cwd: canonical,
      path: '.',
      display: (file: string) =>
        scoped && file.startsWith('./') && !/\/(?:\.{1,2})?(?:\/|$)/.test(file)
          ? prefix + file.slice(2)
          : display(resolve(absolute, relative(canonical, resolve(canonical, file)))),
    }
  }

  if (info.type === 'File') {
    return { cwd: dirname(canonical), path: canonical, display: () => display(absolute) }
  }

  return yield* new ToolFailure({
    message: `Cannot search ${path}: Expected a regular file or directory.`,
  })
})

export const formatRipgrepPath = (path: string) =>
  /\r|\n/.test(path) ? JSON.stringify(path) : path

export type RipgrepTarget = Effect.Success<ReturnType<typeof resolveRipgrepTarget>>

type RunRipgrep = <A extends { readonly scanned: boolean }>(
  target: RipgrepTarget,
  flags: ReadonlyArray<string>,
  consume: (stdout: Stream.Stream<string, ToolFailure>) => Effect.Effect<A, ToolFailure>,
) => Effect.Effect<A & { readonly notes: ReadonlyArray<string> }, ToolFailure>

const skippedPath =
  /^rg: (?<path>.+?)(?:: IO error for operation on \k<path>)?: (?<reason>[^:]+ \(os error \d+\))$/m

const skippedPathsNote = (stderr: string, display: RipgrepTarget['display']) => {
  const { path, reason } = skippedPath.exec(stderr)?.groups ?? {}
  const example = path ? `, for example ${formatRipgrepPath(display(path))}: ${reason}` : '.'

  return `[Incomplete results. Could not read some paths${example}]`
}

export const makeRipgrep = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const binary = readVerifiedRipgrepPath.pipe(Effect.provideService(FileSystem.FileSystem, fs))

  const run: RunRipgrep = Effect.fnUntraced(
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

      if (code === 2 && output.scanned) {
        return { ...output, notes: [skippedPathsNote(stderr, target.display)] }
      }

      if (code !== 0 && code !== 1) {
        return yield* new ToolFailure({
          message: `ripgrep: ${stderr.trim() || `exit code ${code}`}`,
        })
      }

      return { ...output, notes: [] }
    },
    Effect.scoped,
    Effect.catchTag('PlatformError', (error) =>
      Effect.fail(new ToolFailure({ message: `Cannot run ripgrep (${error.reason._tag}).` })),
    ),
  )

  return {
    resolveTarget: (workingDirectory: string, path?: string) =>
      resolveRipgrepTarget(fs, workingDirectory, path),
    run,
  }
})

export type Ripgrep = Effect.Success<typeof makeRipgrep>
