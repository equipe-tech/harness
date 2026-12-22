import { homedir } from 'node:os'
import { resolve } from 'node:path'

import { Config, Effect, Schema } from 'effect'
import type { FileSystem } from 'effect'

import type { ClaudeLaunch } from './claude-process.ts'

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

export const configuredCommand = Effect.fnUntraced(function* (command: ClaudeLaunch) {
  const configured = Object.hasOwn(command.env, 'CLAUDE_CONFIG_DIR')
    ? command.env.CLAUDE_CONFIG_DIR
    : yield* configDirectory

  return (cwd: string): ClaudeLaunch => ({
    ...command,
    cwd,
    env: configured ? { ...command.env, CLAUDE_CONFIG_DIR: resolve(cwd, configured) } : command.env,
  })
})

export const recordedAccount = (
  fs: FileSystem.FileSystem,
  command: ClaudeLaunch,
  directory: string | undefined,
) => {
  const root = directory ?? (command.env.CLAUDE_CONFIG_DIR || command.env.HOME || homedir())

  return fs.readFileString(resolve(command.cwd, root, '.claude.json')).pipe(
    Effect.flatMap(decodeConfig),
    Effect.map(({ oauthAccount: { emailAddress, organizationUuid } }) =>
      accountKey(emailAddress, organizationUuid ?? undefined),
    ),
    Effect.orElseSucceed(() => undefined),
  )
}
