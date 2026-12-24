import type { NewChat as NewChatData, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { BrowseFolders } from '../queries/BrowseFolders.ts'
import { GetNewChat } from '../queries/GetNewChat.ts'
import { GetProjectCheckout } from '../queries/GetProjectCheckout.ts'
import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import { ListSkills } from '../queries/ListSkills.ts'
import { fileSearchDebounce, SearchFiles } from '../queries/SearchFiles.ts'
import { WatchWorkspace } from '../queries/WatchWorkspace.ts'
import { chosenProject, isPath, newChatFileSearch, newChatSkillList } from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'

export const newChatQueries = {
  newChat: { query: GetNewChat, args: () => ({}) },
  workspace: {
    query: WatchWorkspace,
    restore: false as const,
    args: ({ model }: { readonly model: NewChatModel }) =>
      model.group === undefined ? undefined : {},
  },
  usage: {
    query: GetProviderUsage,
    restore: false as const,
    dropPrevious: true as const,
    args: ({ model }: { readonly model: NewChatModel }) =>
      model.open === 'Model' && !model.sending ? {} : undefined,
  },
  folders: {
    query: BrowseFolders,
    dropPrevious: true as const,
    debounce: '120 millis' as const,
    args: ({ model }: { readonly model: NewChatModel }) =>
      model.open === 'Project' && isPath(model.search) ? { path: model.search } : undefined,
  },
  checkout: {
    query: GetProjectCheckout,
    dropPrevious: true as const,
    args: ({
      model,
      props,
      queries: loaded,
    }: {
      readonly model: NewChatModel
      readonly props: { readonly project: string | null }
      readonly queries: {
        readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
      }
    }) => {
      if (!AsyncResult.isSuccess(loaded.newChat)) {
        return undefined
      }

      const project = chosenProject(loaded.newChat.value, model, props.project)

      return project === undefined ? undefined : { project }
    },
  },
  files: {
    query: SearchFiles,
    dropPrevious: true as const,
    debounce: fileSearchDebounce,
    args: ({
      model,
      props,
      queries: loaded,
    }: {
      readonly model: NewChatModel
      readonly props: { readonly project: string | null }
      readonly queries: {
        readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
        readonly checkout: AsyncResult.AsyncResult<ProjectCheckout, WorkspaceError>
      }
    }) => newChatFileSearch(model, loaded, props.project),
  },
  skills: {
    query: ListSkills,
    dropPrevious: true as const,
    args: ({
      model,
      props,
      queries: loaded,
    }: {
      readonly model: NewChatModel
      readonly props: { readonly project: string | null; readonly skillsInSlashMenu: boolean }
      readonly queries: {
        readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
        readonly checkout: AsyncResult.AsyncResult<ProjectCheckout, WorkspaceError>
      }
    }) => newChatSkillList(model, loaded, props),
  },
}
