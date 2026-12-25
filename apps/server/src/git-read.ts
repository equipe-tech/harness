import { Effect } from 'effect'

import { GitFailure } from './git-checkout.ts'

const outputLimit = 8 * 1024 * 1024
const timeLimit = '10 seconds'
const stopGrace = 1000
const withoutIndexWrites = ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false']

const spawnGit = (cwd: string, args: ReadonlyArray<string>) =>
  Bun.spawn(['git', ...withoutIndexWrites, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })

const collect = async (child: ReturnType<typeof spawnGit>, encoding: 'utf8' | 'latin1') => {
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

const stop = async (child: ReturnType<typeof spawnGit>) => {
  child.kill('SIGTERM')

  const forced = setTimeout(() => child.kill('SIGKILL'), stopGrace)

  await child.exited

  clearTimeout(forced)
}

export const readGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  encoding: 'utf8' | 'latin1' = 'utf8',
) => {
  const failed = (cause: unknown) => new GitFailure({ args, output: String(cause) })

  return Effect.acquireUseRelease(
    Effect.try({ try: () => spawnGit(cwd, args), catch: failed }),
    (child) =>
      Effect.tryPromise({ try: () => collect(child, encoding), catch: failed }).pipe(
        Effect.timeoutOrElse({
          duration: timeLimit,
          orElse: () => Effect.fail(failed('Timed out')),
        }),
      ),
    (child) => Effect.promise(() => stop(child)),
  )
}

export const readGitOutput = (
  cwd: string,
  args: ReadonlyArray<string>,
  encoding?: 'utf8' | 'latin1',
) =>
  readGit(cwd, args, encoding).pipe(
    Effect.flatMap(({ code, stdout }) =>
      code === 0
        ? Effect.succeed(stdout)
        : Effect.fail(new GitFailure({ args, output: `Exit code ${code}` })),
    ),
  )
