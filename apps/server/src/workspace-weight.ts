import type { Workspace } from '@harness/contracts/workspace-sync'

const summaryOverheadBytes = 256

export const workspaceWeight = ({ threads }: Workspace, limit: number) => {
  let bytes = threads.length * summaryOverheadBytes

  for (const { id, project, projectName, title, coordinator, group, lifecycle } of threads) {
    if (bytes > limit) {
      break
    }

    bytes +=
      2 *
      (id.length + project.length + projectName.length + title.length + (coordinator?.length ?? 0))

    if (group) {
      bytes += 2 * (group.id.length + group.name.length)
    }

    if (lifecycle) {
      bytes += 2 * lifecycle.revision.length
    }
  }

  return bytes
}
