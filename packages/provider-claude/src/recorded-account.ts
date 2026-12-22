import { homedir } from 'node:os'
import { join } from 'node:path'

import type { RunId } from '@harness/contracts/ids'
import { Config, ConfigProvider, Effect, Option, Schema } from 'effect'
import type { FileSystem } from 'effect'

import type { ClaudeAccount } from './claude-accounts.ts'
import type { ClaudeCommand } from './claude-process.ts'

const configDirectory = Config.String('CLAUDE_CONFIG_DIR').pipe(Config.withDefault(''))

const decodeConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      oauthAccount: Schema.Struct({
        emailAddress: Schema.NonEmptyString,
        organizationUuid: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
)

export const accountKey = (email: string, organization: string | undefined) =>
  new Bun.CryptoHasher('sha256')
    .update(`${organization ?? ''}\n${email.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 32)

export const recordedAccountReader = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  env: ClaudeCommand['env'],
) {
  const inherited = yield* ConfigProvider.ConfigProvider

  const configured = yield* configDirectory.parse(
    ConfigProvider.orElse(ConfigProvider.fromEnvRecord(env), inherited),
  )

  return (directory: string | undefined) =>
    fs.readFileString(join(directory ?? (configured || homedir()), '.claude.json')).pipe(
      Effect.flatMap(decodeConfig),
      Effect.map(({ oauthAccount: { emailAddress, organizationUuid } }) =>
        accountKey(emailAddress, organizationUuid ?? undefined),
      ),
      Effect.orElseSucceed(() => undefined),
    )
})

const confirmedRunLimit = 128

export const resolveForRuns = <E>(
  recordedAccount: Effect.Success<ReturnType<typeof recordedAccountReader>>,
  bind: Effect.Effect<Option.Option<ClaudeAccount>, E>,
  find: (id: string) => Effect.Effect<ClaudeAccount | undefined, E>,
) => {
  const confirmed = new Map<RunId, ClaudeAccount>()

  const confirm = (run: RunId, account: ClaudeAccount) => {
    confirmed.delete(run)

    confirmed.set(run, account)

    const [oldest] = confirmed.keys()

    if (confirmed.size > confirmedRunLimit && oldest !== undefined) {
      confirmed.delete(oldest)
    }
  }

  return Effect.fnUntraced(function* (run: RunId, requested: Option.Option<string>) {
    const known = confirmed.get(run)

    if (
      known !== undefined &&
      Option.contains(requested, known.id) &&
      (yield* recordedAccount(known.directory)) === known.id
    ) {
      return Option.some(known)
    }

    const current = Option.isSome(requested)
      ? Option.fromUndefinedOr(yield* find(requested.value))
      : yield* bind

    if (Option.isSome(current)) {
      confirm(run, current.value)
    }

    return current
  })
}
