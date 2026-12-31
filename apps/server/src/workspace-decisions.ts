import type { ModelProvider } from '@harness/agent-loop/model-provider'
import type { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import type { ThreadId } from '@harness/contracts/ids'
import { DecisionObserver, defaultObserver } from '@harness/contracts/project-decisions'
import type {
  DecisionScope,
  DecisionUpdate,
  ObserverSettings,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { RunObserver } from '@harness/thread-runtime/run-observation'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import {
  Clock,
  Context,
  Effect,
  FiberSet,
  Layer,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'

import { agentDrafts } from './decide-tool.ts'
import { makeDecisionObserver, observerSelection } from './decision-observer.ts'

type Store = ThreadCatalog['Service']['decisions']

const sameObserver = Schema.toEquivalence(DecisionObserver)

type Pending = NonNullable<Parameters<Store['read']>[1]>

export class WorkspaceDecisions extends Context.Service<
  WorkspaceDecisions,
  {
    readonly settings: Effect.Effect<ObserverSettings, WorkspaceError>
    readonly configure: (
      change: ObserverSettings,
    ) => Effect.Effect<ObserverSettings, WorkspaceError>
    readonly get: (scope: DecisionScope) => Effect.Effect<ProjectDecisions, WorkspaceError>
    readonly watch: (scope: DecisionScope) => Stream.Stream<ProjectDecisions, WorkspaceError>
    readonly update: (update: DecisionUpdate) => Effect.Effect<ProjectDecisions, WorkspaceError>
    readonly refresh: (project: string | null) => Effect.Effect<void>
  }
>()('@harness/server/WorkspaceDecisions') {
  static readonly readOnly = Layer.succeed(WorkspaceDecisions, {
    settings: Effect.succeed({ version: 'preview', observer: defaultObserver }),
    configure: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    get: (scope) =>
      Effect.succeed({
        ...scope,
        version: 'preview',
        permitted: false,
        observer: defaultObserver,
        decisions: [],
        proposal: null,
      }),
    watch: () => Stream.empty,
    update: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    refresh: () => Effect.void,
  })
}

export const makeWorkspaceDecisions = Effect.fnUntraced(function* (
  store: Store,
  provider: ModelProvider['Service'],
  ledger: QuotaLedger['Service'] | undefined,
) {
  const fork = yield* FiberSet.makeRuntime()
  const updates = yield* SubscriptionRef.make<string | null>(null)
  const pending = new Map<ThreadId, Pending>()
  const writing = yield* Semaphore.make(1)
  const suggest = makeDecisionObserver(provider, ledger)
  const drafts = agentDrafts(store)

  yield* store.closeSuggestions.pipe(Effect.ignore({ log: 'Warn' }))

  const notify = (project: string | null) => SubscriptionRef.set(updates, project)

  const forget = (dropped: ReadonlyArray<readonly [ThreadId, Pending]>) => {
    for (const [thread, entry] of dropped) {
      if (pending.get(thread) === entry) {
        pending.delete(thread)
      }
    }

    return store.unanswered(dropped.map(([, { proposal }]) => proposal.id)).pipe(Effect.ignore)
  }

  const outdated = ([thread, entry]: readonly [ThreadId, Pending]) =>
    store.read({ project: entry.project, thread }, entry).pipe(
      Effect.map(({ proposal }) => proposal === null),
      Effect.orElseSucceed(() => true),
    )

  const refresh = Effect.fnUntraced(function* (project: string | null) {
    const affected = [...pending].filter(([, entry]) => !project || entry.project === project)

    yield* forget(yield* Effect.filter(affected, outdated))

    yield* drafts.release(project)

    yield* notify(project)
  })

  const get = (scope: DecisionScope) =>
    Effect.suspend(() => store.read(scope, pending.get(scope.thread)))

  const configure = Effect.fnUntraced(function* (update: ObserverSettings) {
    const { observer } = update

    if (!observerSelection(provider.models, observer)) {
      const current = (yield* store.settings).observer

      if (
        observer.enabled ||
        observer.model !== current.model ||
        observer.thinking !== current.thinking
      ) {
        return yield* new WorkspaceError({ reason: 'InvalidSettings' })
      }
    }

    const saved = yield* store.configure(update)

    drafts.clear()

    yield* forget([...pending])

    yield* notify(null)

    return saved
  })

  const apply = Effect.fnUntraced(function* (update: DecisionUpdate) {
    const { project, thread, change } = update
    const saved = yield* store.update(update, pending.get(thread))

    if (change._tag === 'Dismiss') {
      pending.delete(thread)

      yield* notify(project)
    } else {
      yield* refresh(project)
    }

    return saved
  })

  const publish = Effect.fnUntraced(function* (entry: Pending) {
    const { project, proposal } = entry
    const { thread } = proposal.source
    const view = yield* store.read({ project, thread }, entry)

    if (!view.proposal) {
      return yield* store.unanswered([proposal.id])
    }

    pending.set(thread, entry)

    const evicted = [...pending].slice(0, -64)

    yield* forget(evicted)

    yield* Effect.forEach(evicted, ([, oldest]) => notify(oldest.project), { discard: true })

    yield* notify(project)
  })

  const review = Effect.fnUntraced(function* (
    thread: ThreadId,
    end: Parameters<Store['observation']>[1],
    draft: ReturnType<typeof drafts.take>,
  ) {
    if (draft) {
      const entry = yield* store.agentProposal(thread, end, draft)

      if (entry) {
        return yield* writing.withPermit(publish(entry))
      }
    }

    const input = yield* store.observation(thread, end)

    if (!input) {
      return
    }

    const { project, version, through } = input

    const current = store.read({ project, thread }).pipe(
      Effect.map((view) => view.permitted && view.observer.enabled && view.version === version),
      Effect.orElseSucceed(() => false),
    )

    const allowed = store.read({ project, thread }).pipe(
      Effect.map((view) => view.permitted && sameObserver(view.observer, input.observer)),
      Effect.orElseSucceed(() => false),
    )

    const revoked = SubscriptionRef.changes(updates).pipe(
      Stream.filter((changed) => !changed || changed === project),
      Stream.mapEffect(() => allowed),
      Stream.filter((permitted) => !permitted),
      Stream.runHead,
    )

    const { proposal, outcome, usage, duration } = yield* suggest(input, current, revoked)
    const { model, thinking } = input.observer

    yield* store
      .observed({
        id: proposal?.id ?? crypto.randomUUID(),
        thread,
        project,
        model,
        thinking,
        outcome,
        askedAt: input.askedAt,
        at: yield* Clock.currentTimeMillis,
        duration,
        usage,
      })
      .pipe(Effect.ignore({ log: 'Warn' }))

    if (proposal) {
      yield* writing.withPermit(publish({ project, version, through, proposal }))
    }
  })

  const observe: RunObserver['Service'] = (output) => {
    if (output._tag !== 'EventAppended') {
      return
    }

    const { event, threadId } = output
    const draft = drafts.take(threadId, event)

    if (
      event._tag === 'InputQueued' ||
      event._tag === 'InputAccepted' ||
      event._tag === 'QuestionAnswered'
    ) {
      const previous = pending.get(threadId)

      if (previous) {
        fork(Effect.andThen(forget([[threadId, previous]]), notify(previous.project)))
      }
    }

    if (event._tag === 'RunEnded' && !event.failure && !event.waits) {
      fork(
        review(threadId, event, draft).pipe(
          Effect.ignore,
          Effect.catchDefect(() => Effect.void),
        ),
      )
    }
  }

  const service = WorkspaceDecisions.of({
    settings: store.settings,
    configure: (update) => writing.withPermit(configure(update).pipe(Effect.uninterruptible)),
    get,
    update: (update) => writing.withPermit(apply(update).pipe(Effect.uninterruptible)),
    refresh,
    watch: (scope) =>
      SubscriptionRef.changes(updates).pipe(
        Stream.zipWithIndex,
        Stream.filter(([project, index]) => !index || !project || project === scope.project),
        Stream.mapEffect(() => get(scope)),
      ),
  })

  return { service, observe, decide: drafts.tool }
})
