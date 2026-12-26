import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Equal, FileSystem, Semaphore } from 'effect'

import type { ExecutionActivity } from './execution-count.ts'
import { readCheckout } from './git-checkout.ts'
import type { PullRequestAudience } from './pull-request-audience.ts'
import type { PullRequestRepositories } from './pull-request-repositories.ts'
import type { PullRequestStore, ThreadRow } from './pull-request-store.ts'
import { commandCheckout } from './remote-commands.ts'
import type { RemoteCommand } from './remote-commands.ts'
import { makeCheckoutScan, uncheckedThread } from './thread-checkouts.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'
import { unavailable } from './workspace-unavailable.ts'

type Sources = {
  readonly store: PullRequestStore
  readonly repositories: PullRequestRepositories
  readonly audience: PullRequestAudience
  readonly activity: ExecutionActivity
  readonly moved: (checkout: ThreadCheckout, reach: RemoteCommand['reach']) => void
}

const second = 1000
const turnover = 5 * second

const changedRemotely = (before: ThreadCheckout, next: ThreadCheckout) =>
  before.head?.headBranch !== next.head?.headBranch ||
  before.head?.remoteHead !== next.head?.remoteHead

const reachOf = (
  ended: ReadonlyArray<RemoteCommand>,
  rows: ReadonlyArray<ThreadCheckout>,
): ((checkout: ThreadCheckout) => RemoteCommand['reach'] | undefined) => {
  const directories = new Set<string>()
  const projects = new Map<string, RemoteCommand['reach']>()

  for (const command of ended) {
    const found = commandCheckout(command, rows)

    if (found === undefined) {
      continue
    }

    directories.add(found.cwd)

    if (command.reach !== 'Checkout' && projects.get(found.project) !== 'Project') {
      projects.set(found.project, command.reach)
    }
  }

  return ({ cwd, project }) => (directories.has(cwd) ? 'Checkout' : projects.get(project))
}

export const makeFollowedCheckouts = Effect.fnUntraced(function* ({
  store,
  repositories,
  audience,
  activity,
  moved,
}: Sources) {
  const fs = yield* FileSystem.FileSystem
  const scanning = yield* Semaphore.make(1)

  const scanner = makeCheckoutScan(repositories.find)

  let checkouts = new Map(
    (yield* store.threads([])).map((row) => [row.id, uncheckedThread(row)] as const),
  )

  const ranOn = new Map<ThreadId, Set<string>>()
  let seenRunning = new Set<ThreadId>()
  let commands: ReadonlyArray<RemoteCommand> = []
  let revision = 0
  let lastScan: number | undefined

  const { running } = activity

  const read = (rows: ReadonlyArray<ThreadRow>) =>
    scanner.scan(rows).pipe(Effect.provideService(FileSystem.FileSystem, fs))

  const finished = (before: ThreadCheckout, next: ThreadCheckout) =>
    !running.has(next.id) &&
    (seenRunning.has(next.id) || (next.activeAt ?? 0) > (before.activeAt ?? 0))

  const ran = (id: ThreadId, branch: string | null) => {
    if (branch !== null) {
      ranOn.set(id, (ranOn.get(id) ?? new Set()).add(branch))
    }
  }

  const ranSince = (before: ThreadCheckout | undefined, next: ThreadCheckout) =>
    running.has(next.id) ||
    (before?.read === true &&
      before.branch === next.branch &&
      (next.activeAt ?? 0) > (before.activeAt ?? 0))

  const claims = ({ id, cwd, branch }: ThreadCheckout) => {
    const sharing = [...checkouts.values()].filter(
      (other) => other.cwd === cwd && other.coordinator === null && other.archivedAt === null,
    )

    return sharing.length <= 1 || (branch !== null && ranOn.get(id)?.has(branch) === true)
  }

  const changedSince = (before: ThreadCheckout | undefined, next: ThreadCheckout) => {
    if (before === undefined) {
      return lastScan !== undefined
    }

    return before.read && (finished(before, next) || changedRemotely(before, next))
  }

  const withAdded = (
    next: ReadonlyArray<ThreadCheckout>,
    known: ReadonlySet<ThreadId>,
    asked: ReadonlySet<ThreadId>,
  ) => {
    const merged = new Map(next.map((checkout) => [checkout.id, checkout]))

    for (const [id, checkout] of checkouts) {
      const added = !known.has(id) || audience.watched().has(id)

      if (added && !asked.has(id) && !merged.has(id)) {
        merged.set(id, checkout)
      }
    }

    return merged
  }

  const scan = scanning.withPermit(
    Effect.gen(function* () {
      audience.scanStarted()

      revision = activity.revision

      const ended = commands

      commands = []

      const known = new Set(checkouts.keys())

      const asked = new Set([
        ...audience.watched().keys(),
        ...running,
        ...ended.map(({ thread }) => thread),
      ])

      const next = yield* read(yield* store.threads([...asked]))

      const reached = reachOf(ended, next)

      for (const checkout of next) {
        const before = checkouts.get(checkout.id)

        if (ranSince(before, checkout)) {
          ran(checkout.id, checkout.branch)
        }

        const reach = changedSince(before, checkout) ? 'Checkout' : reached(checkout)

        if (reach !== undefined) {
          moved(checkout, reach)
        }
      }

      const merged = withAdded(next, known, asked)
      const changed = !Equal.equals([...merged.values()], [...checkouts.values()])

      checkouts = merged

      seenRunning = new Set(running)

      lastScan = yield* Clock.currentTimeMillis

      if (changed) {
        audience.publish()
      }
    }),
  )

  const interval = () => {
    if (!audience.connected()) {
      return 600 * second
    }

    return audience.watched().size > 0 || running.size > 0 ? turnover : 30 * second
  }

  const stale = (now: number) => {
    if (audience.scanWanted() || lastScan === undefined) {
      return true
    }

    if ([...running].some((id) => !checkouts.has(id))) {
      return true
    }

    const age = now - lastScan
    const ran = audience.connected() && activity.revision !== revision

    return age >= interval() || (ran && age >= turnover)
  }

  const witness = (id: ThreadId) =>
    Effect.gen(function* () {
      const known = checkouts.get(id)

      seenRunning.add(id)

      if (known !== undefined) {
        const { branch } = yield* readCheckout(known.cwd)

        ran(id, branch)
      }
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs))

  const scanWhenStale = Effect.gen(function* () {
    yield* Effect.forEach(running, witness, { discard: true })

    if (stale(yield* Clock.currentTimeMillis)) {
      yield* scan
    }
  })

  const row = (id: ThreadId) =>
    Effect.gen(function* () {
      const found = (yield* store.threads([id])).find((entry) => entry.id === id)

      return found ?? (yield* new WorkspaceError({ reason: 'NotFound' }))
    }).pipe(
      Effect.catchTags({
        SqlError: () => Effect.fail(unavailable()),
        SchemaError: () => Effect.fail(unavailable()),
      }),
    )

  const checkout = (id: ThreadId) =>
    Effect.gen(function* () {
      const known = checkouts.get(id)

      if (known?.read) {
        return known
      }

      const found = yield* row(id)
      const [fresh = uncheckedThread(found)] = yield* read([found])

      checkouts.set(id, fresh)

      return fresh
    })

  return {
    projectOf: (command: RemoteCommand) =>
      commandCheckout(command, [...checkouts.values()])?.project ?? command.cwd,
    commandsEnded: (ended: Iterable<RemoteCommand>) => {
      commands = [...commands, ...ended]

      audience.requestScan()
    },
    scan,
    scanWhenStale,
    claims,
    row,
    checkout,
    list: () => [...checkouts.values()],
    find: (id: ThreadId) => checkouts.get(id),
    forget: scanner.forget,
  }
})
