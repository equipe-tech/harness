import { expect, test } from 'bun:test'

import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

import { makeWorktreeCommands } from './worktree-commands.ts'

const thread = ThreadId.make('coordinator')
const runId = RunId.make('run')
const cellId = CellId.make('cell')
const cmd = 'git worktree add /work/a -b feat/a && bun install'
const additions = [{ path: '/work/a', exact: true, branch: 'feat/a' }]

const started = (id: string, name: string, input: { cmd: string } | { session_id: number }) =>
  ({
    _tag: 'ToolCallStarted',
    runId,
    toolCallId: ToolCallId.make(id),
    nested: { cellId, line: 1, name, arguments: input },
  }) as const

const finished = (id: string, content: { exit_code: number } | { session_id: number }) =>
  ({
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: ToolCallId.make(id),
    outcome: { _tag: 'Completed', content },
  }) as const

const commandsAfter = (events: ReadonlyArray<ThreadEventData>) => {
  const commands = makeWorktreeCommands()

  for (const [index, data] of events.entries()) {
    const event: ThreadEvent = { ...data, sequence: index + 1, recordedAt: (index + 1) * 100 }

    commands.observe(thread, event)
  }

  return commands.succeeded(thread)
}

test('a command that yields counts once a later poll reports its success', () => {
  const yielded = [
    started('exec', 'exec_command', { cmd }),
    finished('exec', { session_id: 7 }),
    started('poll', 'write_stdin', { session_id: 7 }),
  ]

  expect(commandsAfter(yielded)).toEqual([])

  expect(
    commandsAfter([
      ...yielded,
      { _tag: 'CommandSessionClosed', runId, sessionId: 7, reason: 'Exited' },
      finished('poll', { exit_code: 0 }),
    ]),
  ).toEqual([{ additions, startedAt: 100, endedAt: 500 }])

  expect(commandsAfter([...yielded, finished('poll', { exit_code: 1 })])).toEqual([])
})

test('a background command counts only when it completed', () => {
  const background = {
    id: 7,
    name: 'setup',
    command: cmd,
    completion: 'resume',
    startedAt: 40,
    lastLine: '',
  } as const

  const closed = (status: 'completed' | 'error') =>
    commandsAfter([
      {
        _tag: 'CommandSessionOpened',
        runId,
        sessionId: 7,
        background: { ...background, status: 'running' },
      },
      {
        _tag: 'CommandSessionClosed',
        runId,
        sessionId: 7,
        reason: 'Exited',
        background: { name: 'setup', completion: 'resume', status, finishedAt: 90 },
      },
    ])

  expect(closed('completed')).toEqual([{ additions, startedAt: 40, endedAt: 90 }])
  expect(closed('error')).toEqual([])
})
