import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Context, Data, Effect, Layer, Option, Schema, SchemaIssue } from 'effect'

export type ToolOutput = Schema.Json

export class ToolFailure extends Data.TaggedError('ToolFailure')<{ readonly message: string }> {}

export type ToolDefinition = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.Json
}

export type ToolCallIdentity = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
}

export type ToolContext = ToolCallIdentity & { readonly workingDirectory: string }

export type ToolLockMode = 'shared' | 'exclusive' | 'none'

export class ToolWorkingDirectory extends Context.Service<
  ToolWorkingDirectory,
  { readonly forThread: (threadId: ThreadId) => Effect.Effect<string, ToolFailure> }
>()('@harness/agent-loop/ToolWorkingDirectory') {
  static readonly layer = (directory: string) =>
    Layer.succeed(ToolWorkingDirectory, { forThread: () => Effect.succeed(directory) })
}

type ToolExecution = (
  context: ToolContext,
  yieldRequested?: Effect.Effect<void>,
) => Effect.Effect<ToolOutput, ToolFailure>

export type Tool = {
  readonly definition: ToolDefinition
  readonly lockMode: ToolLockMode
  readonly yieldOnStop?: boolean
  readonly prepare: (input: Schema.Json) => Effect.Effect<ToolExecution, ToolFailure>
}

export const defineTool = <A>({
  name,
  description,
  inputSchema,
  lockMode,
  yieldOnStop = false,
  run,
}: {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.Codec<A, unknown>
  readonly lockMode: ToolLockMode
  readonly yieldOnStop?: boolean
  readonly run: (
    args: A,
    context: ToolContext,
    yieldRequested?: Effect.Effect<void>,
  ) => Effect.Effect<ToolOutput, ToolFailure>
}): Tool => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(inputSchema)
  const jsonSchema = Object.keys(definitions).length ? { ...schema, $defs: definitions } : schema
  const decode = Schema.decodeUnknownEffect(inputSchema, { onExcessProperty: 'error' })

  return {
    definition: {
      name,
      description,
      inputSchema: Schema.decodeUnknownSync(Schema.Json)(jsonSchema),
    },
    lockMode,
    yieldOnStop,
    prepare: (input) =>
      decode(input).pipe(
        Effect.mapError(
          (error) =>
            new ToolFailure({
              message: `Invalid arguments for ${name}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
            }),
        ),
        Effect.map(
          (args): ToolExecution =>
            (context, yieldRequested) =>
              run(args, context, yieldRequested),
        ),
      ),
  }
}

export class ToolRegistry extends Context.Service<
  ToolRegistry,
  {
    readonly definitions: ReadonlyArray<ToolDefinition>
    readonly get: (name: string) => Option.Option<Tool>
  }
>()('@harness/agent-loop/ToolRegistry') {
  static readonly make = (tools: ReadonlyArray<Tool>) => {
    const byName = new Map(tools.map((tool) => [tool.definition.name, tool]))

    return ToolRegistry.of({
      definitions: Array.from(byName.values(), ({ definition }) => definition),
      get: (name) => Option.fromUndefinedOr(byName.get(name)),
    })
  }

  static readonly layer = (tools: ReadonlyArray<Tool>) =>
    Layer.succeed(ToolRegistry, ToolRegistry.make(tools))
}
