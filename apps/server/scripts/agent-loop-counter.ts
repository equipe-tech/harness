import type { WorkerResponse } from '../../../packages/agent-loop/src/database-protocol.ts'

export const makeAppendCounter = () => {
  let events = 0
  let commits = 0
  let tailChecks = 0
  let payloadRows = 0
  let readerTrips = 0
  let statements = 0

  const history = (rows: ReadonlyArray<object>) => {
    const [head] = rows

    if (
      head &&
      'payload' in head &&
      head.payload === null &&
      'revision' in head &&
      'schema' in head &&
      'sequence' in head
    ) {
      tailChecks++

      payloadRows += rows.length - 1
    }
  }

  const reader = (reply: WorkerResponse) => {
    if (reply._tag === 'Query') {
      readerTrips++

      statements++

      history(reply.value)
    } else if (reply._tag === 'Lookups') {
      readerTrips++

      statements += reply.value.length

      for (const result of reply.value) {
        if (result._tag === 'Rows') {
          history(result.value)
        }
      }
    }
  }

  const measureReads = () => {
    const checks = tailChecks
    const rows = payloadRows
    const trips = readerTrips
    const queries = statements

    return () => ({
      reader_query_round_trips: readerTrips - trips,
      reader_query_statements: statements - queries,
      history_tail_checks: tailChecks - checks,
      history_tail_payload_rows: payloadRows - rows,
    })
  }

  const observe = (reply: WorkerResponse) => {
    if (reply._tag !== 'Append') {
      return
    }

    const before = events

    for (const member of reply.value) {
      if (member._tag === 'Committed') {
        events += member.receipts.length
      }
    }

    if (events > before) {
      commits++
    }
  }

  const begin = () => {
    const initialEvents = events
    const initialCommits = commits

    return (observed: number) => {
      const committed = events - initialEvents

      if (committed !== observed || committed === 0) {
        throw new Error(`Append receipts cover ${committed} events, observed ${observed}`)
      }

      return commits - initialCommits
    }
  }

  return { observe, begin, reader, measureReads }
}

export type AppendCounter = ReturnType<typeof makeAppendCounter>
