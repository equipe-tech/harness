import type { RunId } from '@harness/contracts/ids'
import type { InstructionFile, ThreadEvent } from '@harness/contracts/thread-event'
import type { PullRequestReport, WatchReport } from '@harness/contracts/thread-watch'

import { noticeRecord } from './notice-text.ts'
import { recordText } from './quoted-record.ts'
import { roomNote } from './room-text.ts'

export type RetainedSessions = ReadonlyMap<RunId, ReadonlyArray<number>>

export const retainedSessions = (events: ReadonlyArray<ThreadEvent>): RetainedSessions => {
  const sessions = new Map<RunId, Array<number>>()

  for (const event of events) {
    if (event._tag === 'CommandSessionOpened' && !event.background) {
      sessions.set(event.runId, [...(sessions.get(event.runId) ?? []), event.sessionId])
    } else if (event._tag === 'CommandSessionClosed') {
      sessions.set(
        event.runId,
        (sessions.get(event.runId) ?? []).filter((id) => id !== event.sessionId),
      )
    }
  }

  return sessions
}

const cancellationNote = (
  { cause, afterEnd }: Extract<ThreadEvent, { _tag: 'RunCancelled' }>,
  sessions: ReadonlyArray<number>,
) => {
  if (afterEnd) {
    return 'The user stopped this thread while no run was open. Nothing wakes it until the user writes or continues.'
  }

  const reason = cause
    ? 'Harness ended the run because its Board wait could not continue.'
    : 'The user cancelled the run.'

  return sessions.length === 0
    ? reason + ' Tools may have partly run, and command sessions may still be running.'
    : `${reason} Tools may have partly run. The run left command sessions ${sessions.join(', ')} running. Use write_stdin to poll or stop them.`
}

type Report = NonNullable<Extract<ThreadEvent, { _tag: 'InputQueued' }>['background']>[number]

const finishedLine = ({ id, status, exitCode }: Report) =>
  `#${id}: ${status}${exitCode === undefined ? '' : ` (exit ${exitCode})`}`

const reportSection = (
  heading: string,
  reports: ReadonlyArray<Report>,
  line: (report: Report) => string,
) => (reports.length === 0 ? [] : [[heading, ...reports.map(line)].join('\n')])

const watchResults: Record<WatchReport['result'], string> = {
  met: 'its check succeeded',
  failed: 'its check exited 100, so the condition cannot be met',
  broken: 'its check could not run five times in a row',
  timedOut: 'its check did not succeed before the timeout',
}

const watchLine = ({ id, name, exitCode, watch }: Report) => {
  if (!watch) {
    return ''
  }

  const exit = exitCode === undefined ? '' : ` (exit ${exitCode})`

  return `#${id} ${JSON.stringify(name ?? 'Watch')}: ${watchResults[watch.result]}${exit}.`
}

const roomLine = ({ id, name, watch }: Report) => {
  const count = watch?.room?.posts ?? 0

  const reason =
    count === 0 ? 'the timeout passed' : `${count} matching ${count === 1 ? 'post' : 'posts'}`

  return `#${id} ${JSON.stringify(name ?? 'Room')}: ${reason}.`
}

const pullRequestEnds: Record<PullRequestReport['end'], string> = {
  merged: 'it merged',
  closed: 'it closed without merging',
  leftQueue: 'it left the merge queue without merging',
  blocked: 'it needs your work before it can go on',
  checksPassed: 'every check of the head finished and none failed',
  checksFailed: 'every check of the head finished and some failed',
  timedOut: 'the timeout passed first',
}

const pullRequestLine = ({ id, watch }: Report) => {
  if (!watch?.pullRequest) {
    return ''
  }

  const { owner, name, number, until, end, head, status, failed, unreadable } = watch.pullRequest

  const facts = [
    `until ${until}`,
    head === undefined ? 'no state was read' : `head ${head}`,
    ...(status === undefined ? [] : [`status ${status}`]),
    ...(failed === 0 ? [] : [`failed checks ${failed}`]),
    ...(unreadable === undefined
      ? []
      : [`GitHub could not be read at the end (${unreadable}), so the state can be old`]),
  ]

  return `#${id} ${owner}/${name}#${number}: ${pullRequestEnds[end]} (${facts.join(', ')}).`
}

const backgroundNote = (reports: ReadonlyArray<Report>) =>
  [
    ...reportSection(
      'Background work finished. Outcomes are saved, but logs can expire. To read a retained log, use background_command with action "output" and the command ID.',
      reports.filter(({ lost, watch }) => !lost && !watch),
      finishedLine,
    ),
    ...reportSection(
      'A watch ended. To read the last output of its check, use watch with action "output" and the ID.',
      reports.filter(({ watch }) => watch && !watch.pullRequest && !watch.room),
      watchLine,
    ),
    ...reportSection(
      'A room watch ended. To keep listening, start another before you end your turn.',
      reports.filter(({ watch }) => watch?.room),
      roomLine,
    ),
    ...reportSection(
      'The watch of a pull request ended. To read the names of failed checks, use watch with action "output" and the ID.',
      reports.filter(({ watch }) => watch?.pullRequest),
      pullRequestLine,
    ),
    ...reportSection(
      'Harness lost background work that you waited for. Its outcome is unknown.',
      reports.filter(({ lost }) => lost),
      ({ id, name }) => `#${id}: ${name ?? 'Background command'}`,
    ),
  ].join('\n\n')

export const continuationNote = (input: Extract<ThreadEvent, { _tag: 'InputQueued' }>) =>
  input.background
    ? backgroundNote(input.background)
    : 'The user asked you to continue. Pick up the work where the last run stopped.'

const note = (runId: RunId, text: string) => ({
  runId,
  message: { _tag: 'RunNote', text } as const,
})

const lostSessionNote = ({
  runId,
  sessionId,
  reason,
  lost,
}: Extract<ThreadEvent, { _tag: 'CommandSessionClosed' }>) => {
  if (reason !== 'Lost' || lost?.completion === 'silent') {
    return undefined
  }

  const text = lost
    ? `Harness lost background command ${JSON.stringify(lost.name)} (#${sessionId}). Its outcome is unknown, and it may have partly run. Check the current state before you decide whether to run it again.`
    : `Harness no longer holds command session ${sessionId}. Its session ID no longer works. Start the command again if you still need it.`

  return note(runId, text)
}

const instructionsNote = (files: ReadonlyArray<InstructionFile>) =>
  [
    'Directory instructions for paths that tools touched. Each file applies to its directory and below and adds to the project instructions. It does not approve actions that already ran.',
    ...files.map(
      ({ path, text, changed }) =>
        `## ${path}${changed ? ' (changed since it was loaded)' : ''}\n\n${text.trim()}`,
    ),
  ].join('\n\n')

const lostOutputNote = (event: Extract<ThreadEvent, { _tag: 'CellOutputLost' }>) => {
  const advice = event.replayOf
    ? `No live tools ran. Use wait on source cell ${event.replayOf}.`
    : 'Use wait for recorded outcomes and check committed thread values before retrying.'

  return `Cell ${event.cellId} ended (${event.status}). Restart lost its uncollected output. ${advice}`
}

const cellRestartNote = (event: Extract<ThreadEvent, { _tag: 'CellEnded' }>) =>
  event.replayOf
    ? `Restart interrupted historical cell ${event.cellId}. No live tools ran. Use wait on the source cell ${event.replayOf} for recorded outcomes.`
    : `Restart interrupted cell ${event.cellId}. Its tools may have partly run. The cell was not replayed. Use wait for recorded outcomes before retrying.`

type ParentObserved = Extract<ThreadEvent, { _tag: 'ParentObserved' }>

const parentStates: Record<ParentObserved['status'], string> = {
  Running: 'is running',
  Waiting: 'is waiting for an answer from the user',
  Failed: 'stopped with a failure',
  Done: 'finished its last run',
  Idle: 'is idle',
}

const threadNote = (event: ThreadEvent) => {
  if (event._tag === 'ThreadRequested') {
    return note(
      event.runId,
      `Recorded request ${JSON.stringify(event.request)} for thread ${JSON.stringify(event.target)}.`,
    )
  }

  if (event._tag === 'ThreadNoticeRead') {
    return note(event.runId, recordText(noticeRecord(event)))
  }

  if (event._tag === 'RoomPostsRead') {
    return note(event.runId, roomNote(event))
  }

  return event._tag === 'ParentObserved'
    ? note(
        event.runId,
        `The parent thread ${parentStates[event.status]}. Its history ends at sequence ${event.through}.`,
      )
    : undefined
}

export const runNote = (event: ThreadEvent, sessions: RetainedSessions) => {
  if (event._tag === 'InstructionsLoaded') {
    return note(event.runId, instructionsNote(event.files))
  }

  if (event._tag === 'RunCancelled') {
    return note(event.runId, cancellationNote(event, sessions.get(event.runId) ?? []))
  }

  if (event._tag === 'CellOutputLost') {
    return note(event.runId, lostOutputNote(event))
  }

  if (event._tag === 'CellEnded' && event.status === 'InterruptedByRestart') {
    return note(event.runId, cellRestartNote(event))
  }

  return event._tag === 'CommandSessionClosed' ? lostSessionNote(event) : threadNote(event)
}
