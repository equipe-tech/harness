import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { sourceButtons } from '../../projects/project-sources.ts'
import type { ProjectSource } from '../../projects/project-sources.ts'

type EmptyState = { readonly noProjects: boolean }

type SourceActions<M> = {
  readonly pickedProjectSource: ((source: ProjectSource) => M) | false
  readonly preparedRepository?: M
}

const projectSourceButtons = <M>(
  h: Html.H<M>,
  { pickedProjectSource, preparedRepository }: SourceActions<M>,
) => {
  if (preparedRepository !== undefined) {
    return h.button
      .class('shortcut')
      .attr('type', 'button')
      .on('click', preparedRepository)
      .children(
        icon(h, 'repository'),
        h.span.class('shortcut-label').children('Prepare repository'),
      )
  }

  return pickedProjectSource !== false && sourceButtons(h, pickedProjectSource)
}

const projectHelp = <M>({ noProjects }: EmptyState, { preparedRepository }: SourceActions<M>) => {
  if (!noProjects) {
    return 'Start a chat in a project, or add another one.'
  }

  return preparedRepository === undefined
    ? 'A project is a folder on this machine that agents work in.'
    : 'A project here is a GitHub repository on this node.'
}

export const noProjectThreads = <M>(h: Html.H<M>, state: EmptyState, actions: SourceActions<M>) =>
  h.div
    .class('sidebar-empty')
    .children(
      h.p
        .class('sidebar-empty-title')
        .children(state.noProjects ? 'No projects yet' : 'No active threads'),
      h.p.class('sidebar-empty-detail').children(projectHelp(state, actions)),
      projectSourceButtons(h, actions),
    )
