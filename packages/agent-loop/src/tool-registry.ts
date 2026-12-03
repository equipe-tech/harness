import { Context, Data, Layer, Option } from 'effect'
import type { Effect, Schema } from 'effect'

export type ToolOutput = Schema.Json

export class ToolFailure extends Data.TaggedError('ToolFailure')<{ readonly message: string }> {}

export type ToolDefinition = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.Json
}

export type Tool = ToolDefinition & {
  readonly parallel: boolean
  readonly run: (args: Schema.Json) => Effect.Effect<ToolOutput, ToolFailure>
}

export class ToolRegistry extends Context.Service<
  ToolRegistry,
  {
    readonly definitions: ReadonlyArray<ToolDefinition>
    readonly get: (name: string) => Option.Option<Tool>
  }
>()('@harness/agent-loop/ToolRegistry') {
  static readonly layer = (tools: ReadonlyArray<Tool>) => {
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    return Layer.succeed(ToolRegistry, {
      definitions: Array.from(byName.values(), ({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
      get: (name) => Option.fromUndefinedOr(byName.get(name)),
    })
  }
}
