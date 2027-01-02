import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Data, Effect } from 'effect'

import { gitProcess } from './git-checkout.ts'
import { stopGit } from './git-read.ts'

const defaultTimeout = 30_000
const defaultLimit = 16 * 1024 * 1024

export class SnapshotGitFailure extends Data.TaggedError('SnapshotGitFailure')<{
  readonly args: ReadonlyArray<string>
  readonly code: number | null
  readonly output: string
}> {}

export class SnapshotTimeout extends Data.TaggedError('SnapshotTimeout')<{
  readonly args: ReadonlyArray<string>
}> {}

export class SnapshotUnsupported extends Data.TaggedError('SnapshotUnsupported')<{
  readonly message: string
}> {}

export class SnapshotTooLarge extends Data.TaggedError('SnapshotTooLarge')<{
  readonly bytes: number
}> {}

export class SnapshotStorageFailure extends Data.TaggedError('SnapshotStorageFailure')<{
  readonly cause: unknown
}> {}

export class StaleSnapshotIndex extends Data.TaggedError('StaleSnapshotIndex') {}

type GitEnvironment = Readonly<Record<string, string | undefined>>

type RunOptions = {
  readonly env?: GitEnvironment
  readonly input?: string
  readonly timeout?: number
  readonly limit?: number
  readonly allowFailure?: boolean
  readonly encoding?: 'utf8' | 'latin1'
}

const repositorySelectors = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH',
]

export const inheritedEnvironment = (cwd: string): NodeJS.ProcessEnv => gitProcess(cwd).env

const serverConfig = [
  ['safe.bareRepository', 'explicit'],
  ['maintenance.auto', 'false'],
  ['gc.auto', '0'],
  ['core.hooksPath', '/dev/null'],
  ['core.logAllRefUpdates', 'false'],
  ['core.fsmonitor', 'false'],
] as const

type ConfigEntry = readonly [key: string, value: string]

export const snapshotConfig = (cwd: string, ...entries: ReadonlyArray<ConfigEntry>) => {
  const inherited = Number(inheritedEnvironment(cwd).GIT_CONFIG_COUNT ?? 0) || 0
  const config = [...serverConfig, ...entries]

  const variables = config.flatMap(([key, value], index): ReadonlyArray<ConfigEntry> => [
    [`GIT_CONFIG_KEY_${inherited + index}`, key],
    [`GIT_CONFIG_VALUE_${inherited + index}`, value],
  ])

  return {
    GIT_CONFIG_COUNT: String(inherited + config.length),
    ...Object.fromEntries<string>(variables),
  }
}

const gitEnvironment = (cwd: string, env: GitEnvironment | undefined) => ({
  ...inheritedEnvironment(cwd),
  ...Object.fromEntries(repositorySelectors.map((name) => [name, undefined])),
  GIT_OPTIONAL_LOCKS: '0',
  LANGUAGE: 'C',
  ...snapshotConfig(cwd),
  ...env,
})

const collect = async (stream: AsyncIterable<Uint8Array>, limit: number) => {
  const chunks: Array<Uint8Array> = []
  let size = 0

  for await (const chunk of stream) {
    size += chunk.byteLength

    if (size <= limit) {
      chunks.push(chunk)
    }
  }

  return { bytes: Buffer.concat(chunks), truncated: size > limit }
}

const start = (cwd: string, args: ReadonlyArray<string>, { env, input, encoding }: RunOptions) =>
  spawnGit(args, {
    cwd,
    env: gitEnvironment(cwd, env),
    stdin: input === undefined ? 'ignore' : Buffer.from(input, encoding ?? 'utf8'),
    stdout: 'pipe',
    stderr: 'pipe',
  })

export const snapshotGit = (cwd: string, args: ReadonlyArray<string>, options: RunOptions = {}) => {
  const failed = (cause: unknown) =>
    new SnapshotGitFailure({ args, code: null, output: String(cause) })

  return Effect.acquireUseRelease(
    Effect.try({ try: () => start(cwd, args, options), catch: failed }),
    (child) =>
      Effect.tryPromise({
        try: () =>
          Promise.all([
            collect(child.stdout, options.limit ?? defaultLimit),
            collect(child.stderr, 64 * 1024),
            child.exited,
          ]),
        catch: failed,
      }).pipe(
        Effect.timeoutOrElse({
          duration: options.timeout ?? defaultTimeout,
          orElse: () => Effect.fail(new SnapshotTimeout({ args })),
        }),
      ),
    (child) => Effect.promise(() => stopGit(child)),
  ).pipe(
    Effect.flatMap(([stdout, stderr, code]) => {
      const output = stderr.bytes.toString('utf8').trim()

      return (code === 0 || options.allowFailure) && !stdout.truncated
        ? Effect.succeed({
            code,
            output,
            stdout: stdout.bytes.toString(options.encoding ?? 'utf8'),
          })
        : Effect.fail(
            new SnapshotGitFailure({
              args,
              code,
              output: stdout.truncated ? 'Git output exceeds its limit' : output,
            }),
          )
    }),
  )
}

export const snapshotGitText = (
  cwd: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
) => Effect.map(snapshotGit(cwd, args, options), ({ stdout }) => stdout.replace(/\n$/u, ''))

export const listedRecords = (output: string) => output.split('\0').filter((entry) => entry !== '')

export const lastConfigValue = (config: string, key: string) => {
  let value: string | null | undefined

  for (const record of config.split('\0')) {
    const newline = record.indexOf('\n')

    if ((newline === -1 ? record : record.slice(0, newline)) === key) {
      value = newline === -1 ? null : record.slice(newline + 1)
    }
  }

  return value
}

const gitInteger = /^\s*[+-]?(?:0x([\da-f]+)|([1-9]\d*|0[0-7]*))[kmg]?$/iu

export const configEnabled = (config: string, key: string) => {
  const value = lastConfigValue(config, key)

  if (value === undefined) {
    return false
  }

  if (value === null || /^(?:true|yes|on)$/iu.test(value)) {
    return true
  }

  const integer = gitInteger.exec(value)

  return integer !== null && /[1-9a-f]/iu.test(integer[1] ?? integer[2] ?? '')
}

export const durableWrite = [
  '-c',
  'core.fsync=objects,reference',
  '-c',
  'core.fsyncMethod=fsync',
  ...(process.platform === 'darwin' ? ['-c', 'core.fsyncMethod=batch'] : []),
]

export const indexConfig = [
  '-c',
  'sparse.expectFilesOutsideOfPatterns=false',
  '-c',
  'core.splitIndex=false',
  '-c',
  'splitIndex.sharedIndexExpire=never',
  '-c',
  'core.ignorestat=false',
]
