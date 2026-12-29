import { CreateThread, ProjectChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { NewChat } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { fileName } from './file-mentions.ts'

export const StartingChat = Schema.Struct({
  request: CreateThread,
  projectName: ProjectChoice.fields.name,
  provider: ThreadSummary.fields.provider,
  host: Schema.String,
})

export type StartingChat = typeof StartingChat.Type

export const startingChat = (
  { models, host }: Pick<NewChat, 'models' | 'host'>,
  projects: ReadonlyArray<ProjectChoice>,
  request: CreateThread,
): StartingChat => ({
  request,
  projectName:
    projects.find(({ path }) => path === request.project)?.name ?? fileName(request.project),
  provider: models.find(({ id }) => id === request.model)?.provider ?? 'Codex',
  host,
})
