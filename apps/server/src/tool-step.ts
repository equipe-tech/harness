import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { WorkStep } from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'

type ToolStep = Extract<WorkStep, { _tag: 'Tool' }>

const targetLimit = 160

export const clipTarget = (text: string) => {
  const line = text.replaceAll(/[\s\p{Cc}]+/gu, ' ').trim()

  return line.length > targetLimit ? `${line.slice(0, targetLimit - 1)}…` : line
}

const kinds = new Map<string, ToolStep['kind']>([
  ['exec_command', 'Command'],
  ['write_stdin', 'CommandSession'],
  ['read', 'Read'],
  ['search', 'Search'],
  ['files', 'Files'],
  ['recall', 'Recall'],
  ['apply_patch', 'Edit'],
  ['exec', 'Script'],
  ['wait', 'Script'],
  ['ask', 'Question'],
  ['delegate', 'Task'],
])

export const toolKind = (name: string): ToolStep['kind'] => kinds.get(name) ?? 'Other'

const decodeExit = Schema.decodeUnknownOption(Schema.Struct({ exit_code: Schema.Number }))

const exitedWithError = (content: Schema.Json) =>
  Option.exists(decodeExit(content), ({ exit_code }) => exit_code !== 0)

export const toolStatus = (kind: ToolStep['kind'], outcome: ToolOutcome): ToolStep['status'] => {
  switch (outcome._tag) {
    case 'Completed':
      return kind === 'Command' && exitedWithError(outcome.content) ? 'Failed' : 'Completed'
    case 'Failed':
      return 'Failed'
    case 'Cancelled':
      return 'Cancelled'
    case 'NotRunAfterRestart':
    case 'InterruptedByRestart':
      return 'Interrupted'
  }
}
