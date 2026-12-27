import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect } from 'effect'

import { GitFailure } from './git-checkout.ts'

export const gitOutputLimit = 8 * 1024 * 1024
const timeLimit = '10 seconds'
const stopGrace = 1000
const withoutIndexWrites = ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false']

const startRead = (cwd: string, args: ReadonlyArray<string>, input?: Uint8Array) =>
  spawnGit([...withoutIndexWrites, ...args], {
    cwd,
    stdin: input ?? 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })

type GitOutput = AsyncIterable<Uint8Array>

const collect = async (stdout: GitOutput, encoding: 'utf8' | 'latin1') => {
  const chunks: Array<Uint8Array> = []
  let size = 0

  for await (const chunk of stdout) {
    size += chunk.byteLength

    if (size > gitOutputLimit) {
      throw new Error('Git output exceeds its limit')
    }

    chunks.push(chunk)
  }

  return Buffer.concat(chunks).toString(encoding)
}

export const stopGit = async (child: Pick<Bun.Subprocess, 'exited' | 'kill'>) => {
  child.kill('SIGTERM')

  const forced = setTimeout(() => child.kill('SIGKILL'), stopGrace)

  await child.exited

  clearTimeout(forced)
}

const runRead = <A>(
  cwd: string,
  args: ReadonlyArray<string>,
  consume: (stdout: GitOutput) => Promise<A>,
  input?: Uint8Array,
) => {
  const failed = (cause: unknown) => new GitFailure({ args, output: String(cause) })

  return Effect.acquireUseRelease(
    Effect.try({ try: () => startRead(cwd, args, input), catch: failed }),
    (child) =>
      Effect.tryPromise({
        try: async () => ({ stdout: await consume(child.stdout), code: await child.exited }),
        catch: failed,
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeLimit,
          orElse: () => Effect.fail(failed('Timed out')),
        }),
      ),
    (child) => Effect.promise(() => stopGit(child)),
  )
}

export const readGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  encoding: 'utf8' | 'latin1' = 'utf8',
  input?: Uint8Array,
) => runRead(cwd, args, (stdout) => collect(stdout, encoding), input)

export const readGitStream = <A>(
  cwd: string,
  args: ReadonlyArray<string>,
  consume: (stdout: GitOutput) => Promise<A>,
  input?: Uint8Array,
) =>
  runRead(cwd, args, consume, input).pipe(
    Effect.flatMap(({ code, stdout }) =>
      code === 0
        ? Effect.succeed(stdout)
        : Effect.fail(new GitFailure({ args, output: `Exit code ${code}` })),
    ),
  )

export const readGitOutput = (
  cwd: string,
  args: ReadonlyArray<string>,
  encoding: 'utf8' | 'latin1' = 'utf8',
  input?: Uint8Array,
) => readGitStream(cwd, args, (stdout) => collect(stdout, encoding), input)
