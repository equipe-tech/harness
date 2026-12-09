import type { ProjectChoice } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import type { ProjectSource } from '../project-sources.ts'
import { CloneRepositoryDialog } from './CloneRepositoryDialog.ts'
import { NewProjectDialog } from './NewProjectDialog.ts'
import { OpenFolderDialog } from './OpenFolderDialog.ts'

type SourceEvents<M> = {
  readonly added: (project: ProjectChoice) => M
  readonly closed: M
}

export const projectSourceDialog = <M>(
  h: Html.H<M>,
  source: ProjectSource,
  events: SourceEvents<M>,
) => {
  const onEmit = {
    Added: ({ project }: { readonly project: ProjectChoice }) => events.added(project),
    Closed: () => events.closed,
  }

  switch (source) {
    case 'NewProject':
      return NewProjectDialog(h, { key: source, onEmit })
    case 'CloneRepository':
      return CloneRepositoryDialog(h, { key: source, onEmit })
    case 'OpenFolder':
      return OpenFolderDialog(h, { key: source, onEmit })
  }
}
