import type { Database } from 'bun:sqlite'

import { makeMeasures } from './measures.ts'
import type { WatchStatements } from './observed-database.ts'
import { appendGroup, appendWrite } from './writer-requests.ts'
import type { TraceStep } from './writer-trace.ts'

const plainMembers = (step: TraceStep) =>
  step._tag === 'Append'
    ? step.group.filter(
        ({ cell, unless, events }) =>
          cell === undefined && unless === undefined && events.length > 0,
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
  let remaining: Array<number> = []

  watch({
    record: measures.record,
    inserted: () => {
      const [left = 0, ...next] = remaining

      if (left <= 1) {
        remaining = next

        throw new Error('Injected after the last insert of a member')
      }

      remaining = [left - 1, ...next]
    },
  })

  for (const members of groups) {
    remaining = members.map(({ events }) => events.length)

    const results = await appendGroup(db, members.map(appendWrite), measures.record)

    if (results.some(({ _tag }) => _tag !== 'Rejected')) {
      throw new Error('The rollback probe saved an event')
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
