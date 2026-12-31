import type { ThreadId } from '@harness/contracts/ids'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

import { worktreeAdditions } from './worktree-additions.ts'
import type { WorktreeAddition } from './worktree-additions.ts'

type StartedCommand = {
  readonly additions: ReadonlyArray<WorktreeAddition>
  readonly startedAt: number
}

export type WorktreeCommand = StartedCommand & { readonly endedAt: number }

type ThreadCommands = {
  readonly calls: Map<string, StartedCommand>
  readonly sessions: Map<number, StartedCommand>
  readonly succeeded: Array<WorktreeCommand>
}

type Event<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

const decodeCommand = Schema.decodeUnknownOption(Schema.Struct({ cmd: Schema.String }))
const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ session_id: Schema.Int }))
const decodeExit = Schema.decodeUnknownOption(Schema.Struct({ exit_code: Schema.Int }))

const startedCommand = (
  { name, arguments: input }: NestedToolCall,
  startedAt: number,
): StartedCommand | undefined => {
  const command = name === 'exec_command' ? Option.getOrUndefined(decodeCommand(input)) : undefined
  const additions = command ? worktreeAdditions(command.cmd) : []

  return additions.length > 0 ? { additions, startedAt } : undefined
}

export const makeWorktreeCommands = () => {
  const threads = new Map<ThreadId, ThreadCommands>()

  const commandsOf = (thread: ThreadId) => {
    const commands = threads.get(thread) ?? { calls: new Map(), sessions: new Map(), succeeded: [] }

    threads.set(thread, commands)

    return commands
  }

  const continuedCommand = (thread: ThreadId, input: Schema.Json) => {
    const session = Option.getOrUndefined(decodeSession(input))

    return session && threads.get(thread)?.sessions.get(session.session_id)
  }

  const callStarted = (thread: ThreadId, event: Event<'ToolCallStarted'>) => {
    const { nested, toolCallId, recordedAt } = event

    if (!nested || recordedAt === null) {
      return
    }

    const command =
      nested.name === 'write_stdin'
        ? continuedCommand(thread, nested.arguments)
        : startedCommand(nested, recordedAt)

    if (command) {
      commandsOf(thread).calls.set(toolCallId, command)
    }
  }

  const callFinished = (thread: ThreadId, event: Event<'ToolCallFinished'>) => {
    const { toolCallId, outcome, recordedAt } = event
    const commands = threads.get(thread)
    const call = commands?.calls.get(toolCallId)

    commands?.calls.delete(toolCallId)

    if (!commands || !call || outcome._tag !== 'Completed') {
      return
    }

    const session = Option.getOrUndefined(decodeSession(outcome.content))

    if (session) {
      commands.sessions.set(session.session_id, call)
    } else if (
      recordedAt !== null &&
      Option.exists(decodeExit(outcome.content), ({ exit_code }) => exit_code === 0)
    ) {
      commands.succeeded.push({ ...call, endedAt: recordedAt })
    }
  }

  const sessionOpened = (thread: ThreadId, event: Event<'CommandSessionOpened'>) => {
    const { background, sessionId } = event
    const additions = background ? worktreeAdditions(background.command) : []

    if (background && additions.length > 0) {
      commandsOf(thread).sessions.set(sessionId, { additions, startedAt: background.startedAt })
    }
  }

  const sessionClosed = (thread: ThreadId, event: Event<'CommandSessionClosed'>) => {
    const { background, sessionId } = event
    const commands = threads.get(thread)
    const command = commands?.sessions.get(sessionId)

    commands?.sessions.delete(sessionId)

    if (command && background?.status === 'completed') {
      commands?.succeeded.push({ ...command, endedAt: background.finishedAt })
    }
  }

  return {
    observe: (thread: ThreadId, event: ThreadEvent) => {
      switch (event._tag) {
        case 'ToolCallStarted':
          return callStarted(thread, event)
        case 'ToolCallFinished':
          return callFinished(thread, event)
        case 'CommandSessionOpened':
          return sessionOpened(thread, event)
        case 'CommandSessionClosed':
          return sessionClosed(thread, event)
        default:
          return undefined
      }
    },
    succeeded: (thread: ThreadId): ReadonlyArray<WorktreeCommand> =>
      threads.get(thread)?.succeeded ?? [],
    retire: (thread: ThreadId, commands: ReadonlyArray<WorktreeCommand>) => {
      const saved = threads.get(thread)

      if (saved) {
        const succeeded = saved.succeeded.filter((command) => !commands.includes(command))

        threads.set(thread, { ...saved, succeeded })
      }
    },
    forget: (thread: ThreadId) => {
      threads.delete(thread)
    },
  }
}

export type WorktreeCommands = ReturnType<typeof makeWorktreeCommands>
