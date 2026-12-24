import type { RunId } from '@harness/contracts/ids'
import type { InstructionFile, ThreadEvent } from '@harness/contracts/thread-event'

import type { ModelMessage } from './thread-projections.ts'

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

const cancellationNote = (sessions: ReadonlyArray<number>) =>
  sessions.length === 0
    ? 'The user cancelled the run. Tools may have partly run, and command sessions may still be running.'
    : `The user cancelled the run. Tools may have partly run. The run left command sessions ${sessions.join(', ')} running. Use write_stdin to poll or stop them.`

export const continuationNote = (input: Extract<ThreadEvent, { _tag: 'InputQueued' }>) =>
  input.background
    ? [
        'Background work finished. Outcomes are saved, but logs can expire. To read a retained log, use background_command with action "output" and the command ID.',
        ...(input.background === true
          ? []
          : input.background.map(
              ({ id, status, exitCode }) =>
                `#${id}: ${status}${exitCode === undefined ? '' : ` (exit ${exitCode})`}`,
            )),
      ].join('\n')
    : 'The user asked you to continue. Pick up the work where the last run stopped.'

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

export const runNote = (
  event: ThreadEvent,
  sessions: RetainedSessions,
):
  | {
      readonly runId: RunId
      readonly message: Extract<ModelMessage, { _tag: 'RunNote' }>
    }
  | undefined => {
  if (event._tag === 'ThreadRequested') {
    const text = `Recorded request ${JSON.stringify(event.request)} for thread ${JSON.stringify(event.target)}.`

    return { runId: event.runId, message: { _tag: 'RunNote', text } }
  }

  if (event._tag === 'InstructionsLoaded') {
    return {
      runId: event.runId,
      message: { _tag: 'RunNote', text: instructionsNote(event.files) },
    }
  }

  if (event._tag === 'RunCancelled') {
    return {
      runId: event.runId,
      message: {
        _tag: 'RunNote',
        text: cancellationNote(sessions.get(event.runId) ?? []),
      },
    }
  }

  if (event._tag === 'CellOutputLost') {
    return { runId: event.runId, message: { _tag: 'RunNote', text: lostOutputNote(event) } }
  }

  if (event._tag === 'CellEnded' && event.status === 'InterruptedByRestart') {
    return {
      runId: event.runId,
      message: {
        _tag: 'RunNote',
        text: cellRestartNote(event),
      },
    }
  }

  if (event._tag === 'CommandSessionClosed' && event.reason === 'Lost') {
    return {
      runId: event.runId,
      message: {
        _tag: 'RunNote',
        text: `Harness no longer holds command session ${event.sessionId}. Its session ID no longer works. Start the command again if you still need it.`,
      },
    }
  }

  return undefined
}
