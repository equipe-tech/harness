import type { TraceStep, TraceWrite } from './writer-trace.ts'

const turnMarks = (step: TraceStep) =>
  step._tag === 'Append'
    ? step.group.flatMap(({ threadId, events }, index) =>
        step.outcomes[index]?._tag === 'Committed'
          ? events.flatMap((event) => {
              if (event._tag === 'InputQueued' || event._tag === 'InputAccepted') {
                return [{ threadId, ended: false }]
              }

              return event._tag === 'RunEnded' && event.failure === undefined
                ? [{ threadId, ended: true }]
                : []
            })
          : [],
      )
    : []

const marksByThread = (steps: ReadonlyArray<TraceStep>) =>
  Map.groupBy(steps.flatMap(turnMarks), ({ threadId }) => threadId)

const flagNumber = (flags: ReadonlyArray<string>, name: string) => {
  const index = flags.indexOf(name)

  return index === -1 ? undefined : Number(flags[index + 1])
}

const requireRequestedTurns = (
  steps: ReadonlyArray<TraceStep>,
  threads: ReadonlySet<TraceWrite['threadId']>,
  flags: ReadonlyArray<string>,
) => {
  const turns = flagNumber(flags, '--turns')

  if (turns === undefined) {
    return
  }

  const concurrency = flagNumber(flags, '--threads')
  const expected = concurrency === undefined ? turns : turns + 1
  const marks = marksByThread(steps)

  const complete = Array.from(threads).filter(
    (thread) => marks.get(thread)?.filter(({ ended }) => ended).length === expected,
  )

  if (threads.size !== (concurrency ?? 1) || complete.length !== threads.size) {
    throw new Error(
      `The capture asked for ${expected} turns on ${concurrency ?? 1} threads. ${complete.length} of ${threads.size} recorded threads completed them.`,
    )
  }
}

export const splitPhases = (steps: ReadonlyArray<TraceStep>, flags: ReadonlyArray<string>) => {
  const threads = new Set(
    steps.flatMap((step) =>
      step._tag === 'Append' ? step.group.map(({ threadId }) => threadId) : [],
    ),
  )

  const waiting = new Set(threads)

  const last = steps.findIndex((step) => {
    for (const { threadId, ended } of turnMarks(step)) {
      if (ended) {
        waiting.delete(threadId)
      }
    }

    return waiting.size === 0
  })

  const warm = steps.slice(last + 1)
  const marks = marksByThread(warm)

  if (last === -1 || Array.from(threads).some((thread) => !marks.get(thread)?.at(-1)?.ended)) {
    throw new Error('The trace needs a second turn that ends on every thread')
  }

  requireRequestedTurns(steps, threads, flags)

  return { cold: steps.slice(0, last + 1), warm }
}

export const describeWorkload = (steps: ReadonlyArray<TraceStep>) => {
  const groups = steps.filter((step) => step._tag === 'Append')
  const members = groups.flatMap(({ group }) => group)
  const events = members.flatMap((write) => write.events)

  return {
    groups: groups.length,
    shared_groups: groups.filter(({ group }) => group.length > 1).length,
    largest_group: groups.reduce((largest, { group }) => Math.max(largest, group.length), 0),
    members: members.length,
    events: events.length,
    event_json_bytes: events.reduce(
      (bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)),
      0,
    ),
    writer_statements: steps.length - groups.length,
  }
}
