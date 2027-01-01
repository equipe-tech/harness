import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { PrepareRepositoryDialog } from './projects/components/PrepareRepositoryDialog.ts'
import { remoteEnvironment } from './workspace/environments.ts'

export const repositoryDialog = (h: H, model: AppModel) => {
  const environment = remoteEnvironment(model)

  return (
    environment !== undefined &&
    model.projectMenu &&
    PrepareRepositoryDialog(h, {
      key: 'app-prepare-repository',
      props: { destination: environment.name },
      onEmit: {
        Prepared: ({ repository }) => AppMessage.PreparedRepository({ repository }),
        Closed: () => AppMessage.ChangedProjectMenu({ open: false }),
      },
    })
  )
}
