import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect } from 'effect'

import { GitFailure } from './git-checkout.ts'

const outputLimit = 8 * 1024 * 1024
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

const collect = async (child: ReturnType<typeof startRead>, encoding: 'utf8' | 'latin1') => {
  const chunks: Array<Uint8Array> = []
  let size = 0

  for await (const chunk of child.stdout) {
    size += chunk.byteLength

    if (size > outputLimit) {
      throw new Error('Git output exceeds its limit')
    }

    chunks.push(chunk)
  }

  return { code: await child.exited, stdout: Buffer.concat(chunks).toString(encoding) }
}

export const stopGit = async (child: Pick<Bun.Subprocess, 'exited' | 'kill'>) => {
  child.kill('SIGTERM')

  const forced = setTimeout(() => child.kill('SIGKILL'), stopGrace)

  await child.exited

  clearTimeout(forced)
}

export const readGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  encoding: 'utf8' | 'latin1' = 'utf8',
  input?: Uint8Array,
) => {
  const failed = (cause: unknown) => new GitFailure({ args, output: String(cause) })

  return Effect.acquireUseRelease(
    Effect.try({ try: () => startRead(cwd, args, input), catch: failed }),
    (child) =>
      Effect.tryPromise({ try: () => collect(child, encoding), catch: failed }).pipe(
        Effect.timeoutOrElse({
          duration: timeLimit,
          orElse: () => Effect.fail(failed('Timed out')),
        }),
      ),
    (child) => Effect.promise(() => stopGit(child)),
  )
}

export const readGitOutput = (
  cwd: string,
  args: ReadonlyArray<string>,
  encoding?: 'utf8' | 'latin1',
  input?: Uint8Array,
) =>
  readGit(cwd, args, encoding, input).pipe(
    Effect.flatMap(({ code, stdout }) =>
      code === 0
        ? Effect.succeed(stdout)
        : Effect.fail(new GitFailure({ args, output: `Exit code ${code}` })),
    ),
  )
