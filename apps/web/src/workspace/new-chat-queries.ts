import { AsyncResult } from 'effect/reactivity'

import { BrowseFolders } from '../queries/BrowseFolders.ts'
import { GetCaptainWork } from '../queries/GetCaptainWork.ts'
import { GetNewChat } from '../queries/GetNewChat.ts'
import { GetProjectCheckout } from '../queries/GetProjectCheckout.ts'
import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import { ListSkills } from '../queries/ListSkills.ts'
import { fileSearchDebounce, SearchFiles } from '../queries/SearchFiles.ts'
import { WatchWorkspace } from '../queries/WatchWorkspace.ts'
import { chatTarget } from './captain-chat.ts'
import {
  chosenProject,
  isPath,
  listsMentions,
  newChatFileSearch,
  newChatSkillList,
} from './new-chat-state.ts'
import type { NewChatLoaded, NewChatModel } from './new-chat-state.ts'
import type { WorkspaceResult } from './workspace-connection.ts'

type Scope = {
  readonly model: NewChatModel
  readonly props: { readonly project: string | null; readonly skillsInSlashMenu: boolean }
  readonly queries: NewChatLoaded
}

export const newChatQueries = {
  newChat: { query: GetNewChat, args: () => ({}) },
  workspace: {
    query: WatchWorkspace,
    restore: false as const,
    args: ({ model }: { readonly model: NewChatModel }) =>
      model.group === undefined && model.captain === null && !listsMentions(model) ? undefined : {},
  },
  captainWork: {
    query: GetCaptainWork,
    restore: false as const,
    dropPrevious: true as const,
    args: ({
      model,
      props,
      queries: { newChat, workspace },
    }: {
      readonly model: NewChatModel
      readonly props: { readonly project: string | null }
      readonly queries: Pick<NewChatLoaded, 'newChat'> & { readonly workspace: WorkspaceResult }
    }) => {
      const captain = AsyncResult.isSuccess(newChat)
        ? chatTarget(model, chosenProject(newChat.value, model, props.project), {
            workspace,
            newChat,
          }).captain
        : undefined

      return captain && { id: captain.id }
    },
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
      readonly queries: Pick<NewChatLoaded, 'newChat'>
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
    args: ({ model, props, queries: loaded }: Scope) =>
      newChatFileSearch(model, loaded, props.project),
  },
  skills: {
    query: ListSkills,
    dropPrevious: true as const,
    args: ({ model, props, queries: loaded }: Scope) => newChatSkillList(model, loaded, props),
  },
}
