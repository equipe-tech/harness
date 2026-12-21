import { threadDelta } from '@harness/contracts/workspace-sync'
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

const newBase = (): Base => ({ workspace: undefined, readers: 0, bytes: 0 })

export const makeWorkspaceBases = () => {
  const lists = new Set<Base>()
  const published = new WeakMap<Workspace, Base>()
  let current = newBase()
  let handoff = new WeakMap<Base, ReturnType<typeof threadDelta>>()
  let retainedBytes = 0

  const forget = (base: Base) => {
    lists.delete(base)

    retainedBytes -= base.bytes

    base.bytes = 0
    base.workspace = undefined
  }

  const publish = (workspace: Workspace, changed: boolean) => {
    if (changed) {
      handoff = new WeakMap()

      if (current.workspace) {
        current.bytes = workspaceWeight(current.workspace, maxBytes)

        retainedBytes += current.bytes
      }

      for (const entry of lists) {
        if (lists.size < maxLists && retainedBytes <= maxBytes) {
          break
        }

        if (entry === current && entry.workspace) {
          handoff.set(entry, threadDelta(entry.workspace.threads, workspace.threads))
        }

        forget(entry)
      }

      current = newBase()
    }

    published.set(workspace, current)
  }

  const deltaFor = (base: Base, next: Base | undefined, workspace: Workspace) => {
    if (next === current && handoff.has(base)) {
      return handoff.get(base)
    }

    if (!base.workspace) {
      return
    }

    const delta = threadDelta(base.workspace.threads, workspace.threads)

    if (next === current && base.readers > 1) {
      handoff.set(base, delta)
    }

    return delta
  }

  const acquireBase = Effect.gen(function* () {
    let held: Base | undefined

    const release = () => {
      if (held && --held.readers === 0) {
        forget(held)

        handoff.delete(held)
      }

      held = undefined
    }

    yield* Effect.addFinalizer(() => Effect.sync(release))

    return (workspace: Workspace) => {
      const next = published.get(workspace)
      const base = held?.workspace
      const delta = held && deltaFor(held, next, workspace)

      release()

      if (next && (next === current || next.workspace)) {
        next.readers++

        next.workspace ??= workspace

        lists.add(next)

        held = next
      }

      return { base, delta }
    }
  })

  return { publish, acquireBase }
}
