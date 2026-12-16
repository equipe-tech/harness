import type { Database } from 'bun:sqlite'

import type { ProjectionNotice } from './database-protocol.ts'
import type { makeProjectionVersion } from './projection-revisions.ts'

export const makeProjectionProbe = (
  db: Database,
  version: ReturnType<typeof makeProjectionVersion>,
  notify: (notice: ProjectionNotice) => void,
) => {
  let previous: { readonly workspace: string; readonly tasks: string } | undefined

  const sample = () => {
    if (!db.inTransaction) {
      try {
        return version.both()
      } catch {
        return
      }
    }
  }

  return () => {
    const next = sample()
    const workspace = !next || previous?.workspace !== next.workspace
    const tasks = !next || previous?.tasks !== next.tasks

    previous = next

    if (workspace || tasks) {
      notify({ _tag: 'ProjectionChanged', workspace, tasks })
    }
  }
}
