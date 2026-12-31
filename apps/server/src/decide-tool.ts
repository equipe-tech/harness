import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { DecisionTool, ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { DecisionText } from '@harness/contracts/project-decisions'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Schema } from 'effect'

type Store = ThreadCatalog['Service']['decisions']

type Draft = Parameters<Store['agentProposal']>[2]

const sameGrant = (draft: Draft, receipt: Pick<Draft, 'project' | 'version' | 'revision'>) =>
  draft.project === receipt.project &&
  draft.version === receipt.version &&
  draft.revision === receipt.revision

const compiled = compileTool({
  name: 'decide',
  description:
    'Propose one new standing project decision in your own words for human review after this run. Use only for a durable convention that will affect future tasks, not a permission, secret, temporary plan or claim about what the user said. Call directly, never inside exec. Do not repeat the draft in chat. It is not saved or authoritative unless the user approves it.',
  inputSchema: Schema.Struct({
    choice: DecisionText.fields.choice,
    instead: Schema.optionalKey(DecisionText.fields.instead),
    why: Schema.optionalKey(DecisionText.fields.why),
  }),
  lockMode: 'none',
})

const unavailable = () =>
  new ToolFailure({ message: 'This project cannot accept a decision proposal right now.' })

export const agentDrafts = (store: Store) => {
  const drafts = new Map<ThreadId, Draft>()
  const verifying = new Set<ToolCallIdentity>()

  const verify = <A>(identity: ToolCallIdentity, check: Effect.Effect<A, ToolFailure>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => verifying.add(identity)),
      () => check,
      () => Effect.sync(() => verifying.delete(identity)),
    )

  const tool: DecisionTool = {
    definition: compiled.definition,
    bind: (access) => {
      const bound = compiled.bind(({ choice, instead = null, why = null }, identity) =>
        verify(
          identity,
          Effect.gen(function* () {
            const { threadId, runId, toolCallId } = identity

            const receipt = yield* store
              .agentDraft(threadId, runId, toolCallId)
              .pipe(Effect.mapError(unavailable))

            if (
              !verifying.has(identity) ||
              !receipt ||
              receipt.project !== access.project ||
              receipt.version !== access.version
            ) {
              return yield* unavailable()
            }

            const previous = drafts.get(threadId)

            if (previous && sameGrant(previous, receipt)) {
              return yield* new ToolFailure({
                message: 'A proposal is already staged for this turn.',
              })
            }

            drafts.delete(threadId)

            drafts.set(threadId, { ...receipt, choice, instead, why })

            for (const [oldest] of [...drafts].slice(0, -64)) {
              drafts.delete(oldest)
            }

            return 'Draft staged for review after this run succeeds. Not approved or saved.'
          }),
        ),
      )

      return {
        ...bound,
        prepare: (input) =>
          bound
            .prepare(input)
            .pipe(
              Effect.mapError(() => new ToolFailure({ message: 'Invalid decision proposal.' })),
            ),
      }
    },
  }

  const cancelChecks = (thread: ThreadId) => {
    for (const check of verifying) {
      if (check.threadId === thread) {
        verifying.delete(check)
      }
    }
  }

  const take = (thread: ThreadId, event: ThreadEvent) => {
    const invalid = invalidatesDraft(event)

    if (invalid || event._tag === 'RunEnded') {
      cancelChecks(thread)
    }

    const draft = drafts.get(thread)

    if (!draft || draft.sequence >= event.sequence) {
      return undefined
    }

    if (event._tag === 'RunEnded' && (!event.waits || event.failure)) {
      drafts.delete(thread)

      return draft
    }

    if (invalid) {
      drafts.delete(thread)
    }

    return undefined
  }

  const release = Effect.fnUntraced(function* (project: string | null) {
    for (const [thread, draft] of drafts) {
      if (project && draft.project !== project) {
        continue
      }

      const gone = yield* store.read({ project: draft.project, thread }).pipe(
        Effect.as(false),
        Effect.catch(({ reason }) => Effect.succeed(reason === 'NotFound')),
      )

      if (gone && drafts.get(thread) === draft) {
        drafts.delete(thread)
      }
    }
  })

  const clear = () => {
    drafts.clear()

    verifying.clear()
  }

  return { tool, take, release, clear }
}

const invalidatesDraft = (event: ThreadEvent) =>
  event._tag === 'QuestionAnswered' ||
  event._tag === 'RunCancelled' ||
  event._tag === 'RunPaused' ||
  (event._tag === 'InputQueued' && !event.continuation && !event.background && !event.origin)
