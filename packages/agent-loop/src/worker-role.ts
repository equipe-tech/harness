import type { WorkerRole } from '@harness/contracts/worker-role'
import { Context, Data, Effect, Option } from 'effect'

import type { Speed, ThinkingLevel } from './model-provider.ts'
import { ToolFailure } from './tool-registry.ts'

export const defaultWorkerName = 'worker'

const readOnlyWorkerName = 'readonly'

const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u

export const isDefinitionName = (name: string) =>
  namePattern.test(name) && name !== defaultWorkerName && name !== readOnlyWorkerName

export type AgentDefinition = {
  readonly description?: string | undefined
  readonly instructions: string
  readonly readOnly: boolean
  readonly model?: string | undefined
  readonly thinking?: ThinkingLevel | undefined
  readonly speed?: Speed | undefined
}

export type NamedAgentDefinition = {
  readonly name: string
  readonly definition: AgentDefinition
}

export class AgentDefinitionError extends Data.TaggedError('AgentDefinitionError')<{
  readonly file: string
  readonly reason: string
}> {
  override get message() {
    return `Cannot use the agent definition ${JSON.stringify(this.file)}: ${this.reason}`
  }
}

export class AgentDefinitions extends Context.Service<
  AgentDefinitions,
  {
    readonly find: (
      directory: string,
      name: string,
    ) => Effect.Effect<Option.Option<AgentDefinition>, AgentDefinitionError>
    readonly list: (
      directory: string,
    ) => Effect.Effect<ReadonlyArray<NamedAgentDefinition>, AgentDefinitionError>
  }
>()('@harness/agent-loop/AgentDefinitions') {}

type RoleChoice = {
  readonly role?: WorkerRole
  readonly model?: string | undefined
  readonly thinking?: ThinkingLevel | undefined
  readonly speed?: Speed | undefined
}

const unknownRole = (
  name: string,
  definitions: Option.Option<typeof AgentDefinitions.Service>,
  directory: string,
) =>
  Effect.gen(function* () {
    const listed = Option.isSome(definitions)
      ? yield* definitions.value.list(directory).pipe(Effect.orElseSucceed(() => []))
      : []

    const names = [defaultWorkerName, readOnlyWorkerName, ...listed.map((entry) => entry.name)]

    return yield* new ToolFailure({
      message: `No worker role is named ${name}. Set name to one of: ${names.join(', ')}.`,
    })
  })

const definedRole = (
  name: string,
  { instructions, readOnly, model, thinking, speed }: AgentDefinition,
): RoleChoice => ({ role: { name, readOnly, instructions }, model, thinking, speed })

const fileRole = (
  name: string,
  definitions: Option.Option<typeof AgentDefinitions.Service>,
  directory: Effect.Effect<string, ToolFailure>,
) =>
  Effect.gen(function* () {
    const cwd = yield* directory

    const found = Option.isSome(definitions)
      ? yield* definitions.value
          .find(cwd, name)
          .pipe(Effect.mapError(({ message }) => new ToolFailure({ message })))
      : Option.none<AgentDefinition>()

    return Option.isSome(found)
      ? definedRole(name, found.value)
      : yield* unknownRole(name, definitions, cwd)
  })

export const resolveWorkerRole = (
  name: string | undefined,
  definitions: Option.Option<typeof AgentDefinitions.Service>,
  directory: Effect.Effect<string, ToolFailure>,
): Effect.Effect<RoleChoice, ToolFailure> => {
  if (name === undefined || name === defaultWorkerName) {
    return Effect.succeed({})
  }

  if (name === readOnlyWorkerName) {
    return Effect.succeed({ role: { name, readOnly: true } })
  }

  if (!isDefinitionName(name)) {
    return Effect.fail(
      new ToolFailure({
        message: `Invalid worker name ${JSON.stringify(name)}. A name has letters, digits, "_" or "-", and starts with a letter or digit.`,
      }),
    )
  }

  return fileRole(name, definitions, directory)
}

const readOnlyNotice =
  'You are a read-only worker. You have no shell and cannot change files. Report what you could not verify.'

const workerBrief =
  'You are a worker. Your coordinator, another agent, gave you this task. You cannot see its conversation. If you need a decision, call ask, and the coordinator answers. Your final message is the result that it receives. State what you did, what you checked, and what you could not verify.'

const workerWaitRule =
  'Harness does not wake a worker, so completion "resume" is not available to you. Wait for a long command in this turn: start it with exec_command and collect it with write_stdin, using a long yield_time_ms. write_stdin returns when the command exits or that time ends, not on new output. To react to a line while the command runs, use a short yield_time_ms and check each result. Do not use sleep, or a shell loop that watches a log file.'

export const workerPrompt = (role?: WorkerRole) =>
  [
    '',
    '# Worker',
    workerBrief,
    role?.readOnly ? undefined : workerWaitRule,
    role && `# Worker role: ${role.name}`,
    role?.instructions,
    role?.readOnly ? readOnlyNotice : undefined,
  ]
    .filter((section) => section !== undefined)
    .join('\n\n')
