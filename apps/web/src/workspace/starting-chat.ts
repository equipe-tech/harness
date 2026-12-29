import { ThreadId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import { CreateThread, ProjectChoice, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type {
  Checkout,
  NewChat,
  ProjectCheckout,
  ThreadDetail,
} from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { fileName } from './file-mentions.ts'

export const StartingChat = Schema.Struct({
  request: CreateThread,
  projectName: ProjectChoice.fields.name,
  provider: ThreadSummary.fields.provider,
  host: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(ThreadId),
})

export type StartingChat = typeof StartingChat.Type

const destinationBranch = (checkout: Checkout, project: ProjectCheckout | undefined) => {
  switch (checkout._tag) {
    case 'Current':
      return project?.current ?? undefined
    case 'Worktree':
      return project?.worktrees.find(({ path }) => path === checkout.path)?.branch ?? undefined
    case 'NewWorktree':
      return checkout.name
    default:
      return checkout.branch
  }
}

export const startupBranch = (
  { id, branch, startup }: Pick<ThreadDetail, 'id' | 'branch' | 'startup'>,
  starting: StartingChat | null,
) => {
  if (branch !== undefined) {
    return branch
  }

  return starting?.thread === id
    ? starting.branch
    : startup && destinationBranch(startup.request.checkout, undefined)
}

export const sendingInput = (starting: StartingChat | null, creating: InputId | null) =>
  creating !== null && starting?.request.inputId === creating ? creating : undefined

export const openedInput = (starting: StartingChat | null, selected: ThreadId | null) =>
  selected !== null && starting?.thread === selected ? starting.request.inputId : undefined

export const startingChat = (
  { models, host }: Pick<NewChat, 'models' | 'host'>,
  projects: ReadonlyArray<ProjectChoice>,
  request: CreateThread,
  checkout: ProjectCheckout | undefined,
): StartingChat => {
  const branch = destinationBranch(request.checkout, checkout)

  return {
    request,
    projectName:
      projects.find(({ path }) => path === request.project)?.name ?? fileName(request.project),
    provider: models.find(({ id }) => id === request.model)?.provider ?? 'Codex',
    host,
    ...(branch !== undefined && { branch }),
  }
}
