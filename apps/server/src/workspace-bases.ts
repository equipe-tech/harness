import type { Workspace } from '@harness/contracts/workspace-sync'
import { Effect } from 'effect'

import { workspaceWeight } from './workspace-weight.ts'

const maxLists = 8
const maxBytes = 8 * 1024 * 1024

type Base = {
  workspace: Workspace | undefined
  readers: number
  bytes: number
}

export const makeWorkspaceBases = () => {
  const lists = new Map<Workspace, Base>()
  let latest: Base | undefined
  let retainedBytes = 0

  const forget = (workspace: Workspace, base: Base) => {
    lists.delete(workspace)

    retainedBytes -= base.bytes

    base.workspace = undefined
  }

  const retain = (workspace: Workspace) => {
    const existing = lists.get(workspace)

    if (existing) {
      existing.readers++

      return existing
    }

    if (latest?.workspace) {
      latest.bytes = workspaceWeight(latest.workspace, maxBytes)

      retainedBytes += latest.bytes
    }

    for (const [old, entry] of lists) {
      if (lists.size < maxLists && retainedBytes <= maxBytes) {
        break
      }

      forget(old, entry)
    }

    latest = { workspace, readers: 1, bytes: 0 }

    lists.set(workspace, latest)

    return latest
  }

  return Effect.gen(function* () {
    let held: Base | undefined

    const release = () => {
      if (held?.workspace && --held.readers === 0) {
        forget(held.workspace, held)
      }

      held = undefined
    }

    yield* Effect.addFinalizer(() => Effect.sync(release))

    return (workspace: Workspace) => {
      const previous = held?.workspace

      release()

      held = retain(workspace)

      return previous
    }
  })
}
