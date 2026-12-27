import { inaccessible } from '@harness/agent-loop/thread-store'
import type { LogAccess, ThreadStore } from '@harness/agent-loop/thread-store'
import type { FileOperations, ToolFailure } from '@harness/agent-loop/tool-registry'
import { ThreadGroup } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { threadReferenceId } from '@harness/contracts/mention'
import { Context, Effect, Schema } from 'effect'

export const referenceId = Schema.StringFromUriComponent.pipe(Schema.decodeTo(ThreadId))

const groupId = Schema.StringFromUriComponent.pipe(Schema.decodeTo(ThreadGroup.fields.id))
const encodeGroup = Schema.encodeSync(groupId)

const Cursor = Schema.Struct({ at: Schema.Natural, thread: referenceId })

type Session = { readonly thread: ThreadId; readonly at: number; readonly title: string | null }

export class ThreadReferences extends Context.Service<
  ThreadReferences,
  {
    readonly access: (caller: ThreadId, run?: RunId) => LogAccess
    readonly list: (
      caller: ThreadId,
      limit: number,
      before?: typeof Cursor.Type,
      scope?: { readonly group: string; readonly run: RunId },
    ) => Effect.Effect<
      { readonly members: ReadonlyArray<Session>; readonly access: LogAccess },
      ToolFailure
    >
  }
>()('@harness/tools/ThreadReferences') {}

export const keywords = Schema.NonEmptyString.check(Schema.isMaxLength(500))

export const filters = {
  search: Schema.optionalKey(
    keywords.annotate({
      description:
        'Rank by any of 1 to 16 whole words using SQLite FTS5. Case and Latin accents are ignored.',
    }),
  ),
  source: Schema.optionalKey(Schema.Literals(['user', 'assistant', 'tool'])),
  signal: Schema.optionalKey(
    Schema.Literals(['decision', 'correction', 'rationale']).annotate({
      description:
        'English or Portuguese wording in user or assistant messages. Verify the original.',
    }),
  ),
  tool: Schema.optionalKey(keywords.annotate({ description: 'Exact tool name.' })),
  file: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description: 'Path in a read or patch call.',
    }),
  ),
  operation: Schema.optionalKey(Schema.Literals(['read', 'change'])),
  since: Schema.optionalKey(
    Schema.Natural.annotate({ description: 'Inclusive Unix time in milliseconds.' }),
  ),
  until: Schema.optionalKey(
    Schema.Natural.annotate({ description: 'Inclusive Unix time in milliseconds.' }),
  ),
}

export const Sessions = Schema.Struct({
  ...filters,
  group: Schema.optionalKey(groupId),
  before: Schema.optionalKey(Cursor),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
}).annotate({
  description:
    'List shared project threads or current members of a referenced group. Filters return excerpts. Follow next even on empty pages. Open with log.thread.',
})

export const recallSessions = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  references: ThreadReferences['Service'] | undefined,
  caller: ThreadId,
  run: RunId,
  request: typeof Sessions.Type,
  files: FileOperations,
) {
  if (!references) {
    return yield* inaccessible()
  }

  const { limit = 5, before, group, ...query } = request

  const { members, access } = yield* references.list(
    caller,
    limit + 1,
    before,
    group ? { group, run } : undefined,
  )

  const page = members.slice(0, limit)
  const last = page.at(-1)
  const filtered = Object.keys(query).length > 0

  const results = yield* Effect.forEach(
    page,
    Effect.fnUntraced(function* ({ thread, at, title }) {
      const key = { thread: threadReferenceId(thread), at }

      if (!filtered) {
        return [{ ...key, ...(title && { title }) }]
      }

      const sharing = { full: false }

      const observed: LogAccess = (sql, source) =>
        access(sql, source).pipe(
          Effect.tap((mode) =>
            Effect.sync(() => {
              sharing.full = mode === 'all'
            }),
          ),
        )

      const result = yield* store
        .searchLog(thread, { ...query, limit: 2 }, files, observed)
        .pipe(Effect.catch(({ message }) => Effect.succeed({ message })))

      if ('message' in result) {
        return [{ ...key, error: result.message }]
      }

      const { events, more } = result

      return events.length
        ? [{ ...key, ...(sharing.full && title && { title }), events, more }]
        : []
    }),
  )

  return JSON.stringify({
    sessions: results.flat(),
    ...(last &&
      members.length > limit && {
        next: {
          sessions: {
            ...request,
            ...(group && { group: encodeGroup(group) }),
            before: { at: last.at, thread: threadReferenceId(last.thread) },
          },
        },
      }),
  })
})
