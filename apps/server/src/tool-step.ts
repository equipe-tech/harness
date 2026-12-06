import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { WorkStep } from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'

type ToolStep = Extract<WorkStep, { _tag: 'Tool' }>

const targetLimit = 160

export const clipTarget = (text: string) => {
  const line = text.replaceAll(/[\s\p{Cc}]+/gu, ' ').trim()

  return line.length > targetLimit ? `${line.slice(0, targetLimit - 1)}…` : line
}

export type ToolDescription = Pick<ToolStep, 'kind' | 'target'> & Pick<Partial<ToolStep>, 'changes'>

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

const field = (args: Schema.Json, key: string) => {
  const value = Option.getOrUndefined(decodeFields(args))?.[key]

  return typeof value === 'string' ? value : ''
}

const fileHeader = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/u

const patchDescription = (args: Schema.Json): ToolDescription => {
  const lines = (typeof args === 'string' ? args : field(args, 'input')).split('\n')
  const paths = lines.flatMap((line) => fileHeader.exec(line)?.[1]?.trim() ?? [])

  if (paths.length === 0) {
    return { kind: 'Edit', target: '' }
  }

  return {
    kind: 'Edit',
    target: clipTarget(paths.join(', ')),
    changes: {
      files: paths.length,
      added: lines.filter((line) => line.startsWith('+')).length,
      removed: lines.filter((line) => line.startsWith('-')).length,
    },
  }
}

const described =
  (kind: ToolStep['kind'], ...keys: ReadonlyArray<string>) =>
  (args: Schema.Json): ToolDescription => ({
    kind,
    target: clipTarget(keys.map((key) => field(args, key)).find((value) => value !== '') ?? ''),
  })

const descriptions = new Map<string, (args: Schema.Json) => ToolDescription>([
  ['exec_command', described('Command', 'cmd')],
  ['write_stdin', described('CommandSession')],
  ['read', described('Read', 'path')],
  ['search', described('Search', 'pattern')],
  ['files', described('Files', 'query', 'glob')],
  ['recall', described('Recall', 'query')],
  ['apply_patch', patchDescription],
  ['exec', described('Script')],
  ['wait', described('Script')],
  ['ask', described('Question', 'question')],
  ['delegate', described('Task', 'task')],
])

export const describeToolCall = (name: string, args: Schema.Json): ToolDescription =>
  descriptions.get(name)?.(args) ?? { kind: 'Other', target: '' }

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
