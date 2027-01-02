import { watchedSnapshot } from './thread-frames.ts'
import type { WatchedWorkspace } from './WorkspaceClient.ts'

export const watchOrder = () => {
  let workspaceGeneration = 0
  let pendingGeneration: number | undefined
  let nextGeneration = 1
  let listMark = 0
  let detailMark = 0

  const reserveGeneration = () => {
    pendingGeneration ??= nextGeneration++

    return pendingGeneration
  }

  return {
    listed: (snapshot: typeof WatchedWorkspace.Type): typeof WatchedWorkspace.Type => {
      if (snapshot.reconnecting) {
        workspaceGeneration = reserveGeneration()
      } else {
        pendingGeneration = undefined

        listMark = detailMark
      }

      const watched = watchedSnapshot(snapshot, workspaceGeneration)

      return listMark === 0 ? watched : { ...watched, listMark }
    },
    detailGeneration: (previous: number | undefined, firstDetail: boolean) => {
      if (previous === undefined || previous < workspaceGeneration) {
        return workspaceGeneration
      }

      if (firstDetail) {
        return reserveGeneration()
      }

      return previous === pendingGeneration ? previous : workspaceGeneration
    },
    markDetail: () => {
      detailMark = listMark + 1

      return detailMark
    },
  }
}
