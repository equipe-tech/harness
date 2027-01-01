import { homedir } from 'node:os'
import { join } from 'node:path'

import { Config, Schema } from 'effect'

import { WorkspaceEnvironment } from './workspace-environment.ts'

export const harnessDatabase = Config.String('HARNESS_DATABASE').pipe(
  Config.withDefault(join(homedir(), '.harness', 'threads.sqlite')),
)

export const ServerState = Schema.Struct({
  pid: Schema.Int,
  url: Schema.NonEmptyString,
  socket: Schema.NonEmptyString,
  environment: Schema.optionalKey(WorkspaceEnvironment),
  threadSession: Schema.optionalKey(Schema.Boolean),
  desktopBuild: Schema.optionalKey(Schema.NonEmptyString),
})

export type ServerState = typeof ServerState.Type

export const serverStateFile = (database: string) => `${database}.server.json`

export const accessTokenFile = (database: string) => `${database}.access-token`

export const sessionKeyFile = (database: string) => `${database}.session-key`

export const serverOwnerFile = (database: string) => `${database}.server-owner`
