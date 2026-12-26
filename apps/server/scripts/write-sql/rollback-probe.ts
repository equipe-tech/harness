import type { Database } from 'bun:sqlite'

import { makeMeasures } from './measures.ts'
import type { WatchStatements } from './observed-database.ts'
import { appendGroup, appendWrite } from './writer-requests.ts'
import type { TraceStep } from './writer-trace.ts'

const plainMembers = (step: TraceStep) =>
  step._tag === 'Append'
    ? step.group.filter(
        ({ cell, unless, events }, index) =>
          step.outcomes[index]?._tag === 'Committed' &&
          cell === undefined &&
          unless === undefined &&
          events.length > 0,
      )
    : []

export const probeRollbacks = async (
  db: Database,
  watch: WatchStatements,
  steps: ReadonlyArray<TraceStep>,
  count: number,
) => {
  const groups = steps
    .flatMap((step) => {
      const members = plainMembers(step)

      return members.length > 1 ? [members] : []
    })
    .slice(-count)

  const measures = makeMeasures()
  let remaining = new Map<string, number>()

  watch({
    record: measures.record,
    attempted: ({ threadId, failed }) => {
      if (failed) {
        return
      }

      const left = (remaining.get(threadId) ?? 0) - 1

      remaining.set(threadId, left)

      if (left === 0) {
        throw new Error('Injected after the last insert of a member')
      }
    },
  })

  for (const members of groups) {
    remaining = new Map(members.map(({ threadId, events }) => [threadId, events.length]))

    const results = await appendGroup(db, members.map(appendWrite), measures.record)

    const missed = members.filter(
      ({ threadId }, index) => results[index]?._tag !== 'Rejected' || remaining.get(threadId) !== 0,
    )

    if (missed.length > 0) {
      throw new Error(
        `The rollback probe did not reach its own failure for ${missed.map(({ threadId }) => threadId).join(', ')}`,
      )
    }
  }

  watch(undefined)

  return {
    groups: groups.length,
    members: groups.flat().length,
    events: groups.flat().reduce((sum, { events }) => sum + events.length, 0),
    measures: measures.summary(),
  }
}
