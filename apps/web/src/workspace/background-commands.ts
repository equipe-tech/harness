import { CommandSummary } from '@harness/contracts/background-command'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema, String } from 'effect'

import { elapsedText } from './work-summary.ts'

export const CommandTarget = Schema.Struct({
  id: CommandSummary.fields.id,
  startedAt: CommandSummary.fields.startedAt,
})

export type CommandTarget = typeof CommandTarget.Type

export const CommandRemoval = Schema.Struct({
  ...CommandTarget.fields,
  threadId: ThreadId,
  request: Schema.Natural,
  state: Schema.Literals(['Pending', 'Failed']),
})

export const CommandSnapshot = Schema.Struct({
  id: ThreadId,
  commands: Schema.Array(CommandSummary),
  failed: Schema.Boolean,
})

export type CommandList = typeof CommandSnapshot.Type & {
  readonly removals: ReadonlyArray<typeof CommandRemoval.Type>
}

export const targetOf = ({ id, startedAt }: CommandTarget): CommandTarget => ({ id, startedAt })

export const sameCommand = (command: CommandTarget, target: CommandTarget | null) =>
  command.id === target?.id && command.startedAt === target.startedAt

export const activeCommand = ({ status }: CommandSummary) =>
  status === 'running' || status === 'stopping'

export const commandTime = (command: CommandSummary, now: number | null) => {
  const end = activeCommand(command) ? now : command.finishedAt

  return end === null || end === undefined ? undefined : elapsedText(end - command.startedAt)
}

export const commandOutcome = ({
  status,
  exitCode,
  lost,
}: Pick<CommandSummary, 'status' | 'exitCode'> & { readonly lost?: true }) => {
  if (lost) {
    return 'Lost when Harness stopped'
  }

  const label = String.capitalize(status)

  return exitCode === undefined ? label : `${label} · exit ${exitCode}`
}

export const commandStatus = (command: CommandSummary) =>
  command.status === 'running' && command.completion === 'resume'
    ? 'Waiting'
    : commandOutcome(command)

export const commandGlyph = (command: CommandSummary): ThreadSummary['status'] => {
  switch (command.status) {
    case 'running':
      return command.completion === 'resume' ? 'Waiting' : 'Running'
    case 'stopping':
      return 'Waiting'
    case 'completed':
      return 'Done'
    case 'stopped':
      return 'Idle'
    case 'error':
      return 'Failed'
  }
}

export const removalState = (list: CommandList, command: CommandTarget) =>
  list.removals.find((item) => sameCommand(item, command))?.state
