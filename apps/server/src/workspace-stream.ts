import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeWorkspaceFrame } from '@harness/contracts/workspace-sync'
import type { WorkspaceCursor, WorkspaceState } from '@harness/contracts/workspace-sync'
import { Stream } from 'effect'

export const workspaceFrames = (snapshots: Stream.Stream<Workspace, WorkspaceError>) =>
  Stream.suspend(() => {
    const epoch = crypto.randomUUID()
    let previous: WorkspaceState | undefined
    let sequence = 0

    return snapshots.pipe(
      Stream.map((workspace) => {
        const cursor: WorkspaceCursor = {
          epoch,
          sequence: ++sequence,
          fingerprint: crypto.randomUUID(),
        }

        const frame = makeWorkspaceFrame(previous, workspace, cursor)

        previous = { workspace, cursor }

        return frame
      }),
    )
  })
