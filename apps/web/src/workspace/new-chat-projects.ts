import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AddProject } from '../projects/project-commands.ts'
import { projectPick } from './new-chat-checkout.ts'
import { NewChatDef, shownProject } from './new-chat-definition.ts'
import type { NewChatUpdate } from './new-chat-definition.ts'
import { closedMenu, confirmedThreads, NewChatMessage } from './new-chat-state.ts'
import { captainBinding } from './project-captain.ts'

export const availableFolders = (folders: NewChatUpdate['queries']['folders']) =>
  AsyncResult.isSuccess(folders) && !folders.waiting ? folders.value : []

export const movedProject = ($: NewChatUpdate, project: string) => {
  const shown = shownProject($)

  return {
    ...projectPick($.model, shown, project, $.props.project),
    ...($.model.captain !== null &&
      project !== shown && {
        captain: captainBinding(confirmedThreads($.queries.workspace), project),
      }),
  }
}

export const pickedProject = NewChatDef.update('PickedProject', ($, { value }) => {
  if ($.model.group !== undefined) {
    return $.model
  }

  if (value === 'add') {
    return $.evolve({ ...closedMenu, sourceMenu: true })
  }

  if (value?.startsWith('folder:')) {
    const path = value.slice('folder:'.length)
    const folder = availableFolders($.queries.folders).find((entry) => entry.path === path)

    if (!folder) {
      return $.model
    }

    if (folder.added) {
      return $.evolve({
        ...closedMenu,
        ...movedProject($, folder.project ?? path),
      })
    }

    return $.evolve(closedMenu).run(
      AddProject.make({ path }).pipe(
        Command.match({
          onSuccess: (project) => NewChatMessage.AddedProject({ project }),
          onFailure: ({ reason }) => NewChatMessage.FailedAddProject({ reason }),
        }),
      ),
    )
  }

  if (value?.startsWith('project:')) {
    const project = value.slice('project:'.length)

    return $.evolve({
      ...closedMenu,
      ...movedProject($, project),
    })
  }

  return $.evolve(closedMenu)
})
