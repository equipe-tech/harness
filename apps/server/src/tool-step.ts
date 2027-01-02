import { updatePlanToolName } from '@harness/contracts/plan-update'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { WorkStep } from '@harness/contracts/workspace-rpc'
import { exitedWithError } from '@harness/tools/command-exit'
import { outlinePatch } from '@harness/tools/patch-outline'
import { Option, Schema } from 'effect'

import { clippedText } from './clipped-text.ts'

type ToolStep = Extract<WorkStep, { _tag: 'Tool' }>

const targetLimit = 160

export const clipTarget = (text: string) =>
  clippedText(text.replaceAll(/[\s\p{Cc}]+/gu, ' ').trim(), targetLimit)

export const questionTarget = ({
  questions,
}: Extract<ThreadEvent, { _tag: 'QuestionAsked' | 'TaskAsked' }>) =>
  clipTarget(
    questions
      .map(({ question, options }) =>
        options.length === 0
          ? question
          : `${question} ${options.map(({ label }) => label).join(' / ')}`,
      )
      .join(' · '),
  )

type ToolDescription = Pick<ToolStep, 'kind' | 'target'> & Pick<Partial<ToolStep>, 'changes'>

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

const field = (args: unknown, key: string) => {
  const value = Option.getOrUndefined(decodeFields(args))?.[key]

  return typeof value === 'string' ? value : ''
}

const patchKey = 'input'

const patchDescription = (args: Schema.Json): ToolDescription =>
  Option.match(outlinePatch(typeof args === 'string' ? args : field(args, patchKey)), {
    onNone: () => ({ kind: 'Edit', target: '' }),
    onSome: ({ paths, lines }) => ({
      kind: 'Edit',
      target: clipTarget(paths.join(', ')),
      ...(lines && { changes: lines }),
    }),
  })

type ToolTarget = {
  readonly keys: ReadonlyArray<string>
  readonly describe: (args: Schema.Json) => ToolDescription
}

const described = (kind: ToolStep['kind'], ...keys: ReadonlyArray<string>): ToolTarget => ({
  keys,
  describe: (args) => ({
    kind,
    target: clipTarget(keys.map((key) => field(args, key)).find((value) => value !== '') ?? ''),
  }),
})

const recallTarget = described('Recall', 'topic', 'userQuery', 'query')

const recallDescription = (args: Schema.Json): ToolDescription => {
  const log = Option.getOrUndefined(decodeFields(args))?.log
  const search = typeof args === 'string' ? args : field(log, 'search')

  return search ? { kind: 'Recall', target: clipTarget(search) } : recallTarget.describe(args)
}

export const toolTargets = new Map<string, ToolTarget>([
  ['exec_command', described('Command')],
  ['background_command', described('Command')],
  ['watch', described('Command')],
  ['write_stdin', described('CommandSession')],
  ['read', described('Read', 'path')],
  ['search', described('Search', 'pattern')],
  ['files', described('Files', 'query', 'glob')],
  ['recall', { keys: [...recallTarget.keys, 'log'], describe: recallDescription }],
  ['rename_branch', described('BranchRename')],
  ['apply_patch', { keys: [patchKey], describe: patchDescription }],
  ['exec', described('Script')],
  ['wait', described('Script')],
  ['ask', described('Question')],
  ['delegate', described('Task', 'task')],
  ['message_worker', described('WorkerMessage', 'text')],
  ['stop_worker', described('Other')],
  [updatePlanToolName, described('Other')],
])

export const describeToolCall = (name: string, args: Schema.Json): ToolDescription =>
  toolTargets.get(name)?.describe(args) ?? { kind: 'Other', target: '' }

export const deliveredImages = ({
  sequence,
  cellDelivery,
}: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>) =>
  cellDelivery?.images?.map((image) => ({ ...image, sequence })) ?? []

const commands = new Set<ToolStep['kind']>(['Command', 'CommandSession'])

export const cellStatuses: Record<
  Extract<ThreadEvent, { _tag: 'CellEnded' }>['status'],
  ToolStep['status']
> = {
  Completed: 'Completed',
  Failed: 'Failed',
  Interrupted: 'Interrupted',
  InterruptedByRestart: 'Interrupted',
}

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
