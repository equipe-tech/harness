import { Result, Schema, SchemaIssue, Struct } from 'effect'

import { speeds, thinkingLevels } from './model-provider.ts'
import type { ModelCapability } from './model-provider.ts'
import { toolDefinition } from './tool-registry.ts'

const DelegateArguments = Schema.Struct({
  task: Schema.String.annotate({
    description:
      'What the worker must do. State the goal, the relevant files, and the result to return.',
  }),
  name: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The worker role: worker (default), readonly, or an agent definition name.',
    }),
  ),
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The model ID for the worker. Omit it to use that of the role, else yours.',
    }),
  ),
  thinking: Schema.optionalKey(
    Schema.Literals(thinkingLevels).annotate({
      description:
        'The thinking level for the worker. Omit it to use that of the role, else yours. The model must accept it.',
    }),
  ),
  speed: Schema.optionalKey(
    Schema.Literals(speeds).annotate({
      description:
        'The speed for the worker. Omit it to use that of the role, else yours. The model must accept it.',
    }),
  ),
  isolate: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Give the worker its own Git worktree.',
    }),
  ),
})

const CaptainDelegateArguments = Schema.Struct({
  ...Struct.omit(DelegateArguments.fields, ['isolate']),
  name: Schema.String.annotate({
    description:
      'The read-only worker role: readonly, or the name of a read-only agent definition.',
  }),
})

export const delegateToolName = 'delegate'

export type DelegateRequest = typeof DelegateArguments.Type

const modelChoice = ({ id, provider, thinkingLevels, speeds }: ModelCapability) =>
  `- ${id} (${provider}). Thinking: ${thinkingLevels.join(', ')}. Speed: ${speeds.join(', ')}.`

const delegateReplies =
  'The result names the worker. It holds the final message of the worker, or a question that the worker asks before it continues. Answer a question with message_worker. Call delegate several times in one response to run tasks in parallel. Each reply resumes you when it arrives, and the other calls show as still working. The user limits how many worker calls can be pending at once. A call past the limit gets an error that names it. When you need more workers, make the remaining calls as replies arrive.'

const modelChoices = (models: ReadonlyArray<ModelCapability>) =>
  models.flatMap((model) => (model.retired === true ? [] : [modelChoice(model)]))

export const delegateTool = (models: ReadonlyArray<ModelCapability>) =>
  toolDefinition({
    name: delegateToolName,
    description: [
      `Delegate one task to a worker agent and wait for its reply. The worker starts without this conversation, in the same working directory unless isolate is set. ${delegateReplies}`,
      'name sets the role of the worker for all its tasks. worker, the default, has your work tools. readonly can only read, search, find files, and recall. It has no shell, so put any diff it must judge in the task. Other names are agent definitions, .agents/agents/<name>.md in the working directory or ~/.agents/agents. One adds instructions and can set read-only, model, thinking, and speed.',
      'Set isolate when several workers write files at once. Each gets a Git worktree with a snapshot of your checkout, without ignored files such as installed dependencies. Its reply says how to integrate its changes.',
      'The worker uses your model, thinking level, and speed unless you or its role set them. It keeps them for every later message. Models:',
      ...modelChoices(models),
    ].join('\n'),
    inputSchema: DelegateArguments,
  })

export const captainDelegateTool = (models: ReadonlyArray<ModelCapability>) =>
  toolDefinition({
    name: delegateToolName,
    description: [
      `Delegate one task to a read-only worker agent and wait for its reply. The worker starts without this conversation, in the same working directory. ${delegateReplies}`,
      'name sets the role of the worker for all its tasks, and a captain can only choose a read-only one. readonly can only read, search, find files, and recall. It has no shell, so put any diff it must judge in the task. Other names are agent definitions, .agents/agents/<name>.md in the working directory or ~/.agents/agents. One adds instructions and can set model, thinking, and speed. A definition that can write is refused.',
      'The worker uses your model, thinking level, and speed unless you or its role set them. It keeps them for every later message. Models:',
      ...modelChoices(models),
    ].join('\n'),
    inputSchema: CaptainDelegateArguments,
  })

const decodeDelegate = Schema.decodeUnknownResult(DelegateArguments, {
  onExcessProperty: 'error',
})

export const decodeTask = (input: Schema.Json) =>
  Result.flatMap(
    Result.mapError(
      decodeDelegate(input),
      (error) =>
        `Invalid arguments for ${delegateToolName}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
    ),
    (decoded) => {
      const task = decoded.task.trim()

      return task === ''
        ? Result.fail('Delegate requires a non-empty task.')
        : Result.succeed({ ...decoded, task })
    },
  )
