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

const exitLine = /^Process exited with code (-?\d+)$/u

const exitCode = (content: Schema.Json) =>
  typeof content === 'string'
    ? Option.map(Option.fromNullishOr(exitLine.exec(content.split('\n', 3)[2] ?? '')?.[1]), Number)
    : Option.map(decodeExit(content), ({ exit_code }) => exit_code)

const exitedWithError = (content: Schema.Json) =>
  Option.exists(exitCode(content), (code) => code !== 0)

const commands = new Set<ToolStep['kind']>(['Command', 'CommandSession'])

export const toolStatus = (kind: ToolStep['kind'], outcome: ToolOutcome): ToolStep['status'] => {
  switch (outcome._tag) {
    case 'Completed':
      return commands.has(kind) && exitedWithError(outcome.content) ? 'Failed' : 'Completed'
    case 'Failed':
      return 'Failed'
    case 'Cancelled':
      return 'Cancelled'
    case 'NotRunAfterRestart':
    case 'InterruptedByRestart':
      return 'Interrupted'
  }
}
