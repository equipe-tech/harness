import type { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { CellDelivery } from '@harness/contracts/thread-event'
import { Context, Data, Effect, Exit, Layer, Option, Schema, SchemaIssue } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

export type ToolOutput = Schema.Json

export class ToolFailure extends Data.TaggedError('ToolFailure')<{ readonly message: string }> {}

export const toolFailureOr =
  (message: string) => (error: ToolFailure | SqlError | Schema.SchemaError) =>
    error._tag === 'ToolFailure' ? error : new ToolFailure({ message })

export type ToolDefinition = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.Json
  readonly outputSchema?: Schema.Json
  readonly format?:
    | { readonly type: 'text' }
    | { readonly type: 'grammar'; readonly syntax: 'lark'; readonly definition: string }
  readonly scriptInputKey?: string
}

export type ToolCallIdentity = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
  readonly nested?: { readonly cellId: CellId; readonly line: number }
}

export type ToolContext = ToolCallIdentity & {
  readonly workingDirectory: string
  readonly worker?: boolean
}

export type ToolLockMode = 'shared' | 'exclusive' | 'none'

export class ToolWorkingDirectory extends Context.Service<
  ToolWorkingDirectory,
  { readonly forThread: (threadId: ThreadId) => Effect.Effect<string, ToolFailure> }
>()('@harness/agent-loop/ToolWorkingDirectory') {
  static readonly fixed = (directory: string) =>
    ToolWorkingDirectory.of({ forThread: () => Effect.succeed(directory) })

  static readonly layer = (directory: string) =>
    Layer.succeed(ToolWorkingDirectory, ToolWorkingDirectory.fixed(directory))
}

export type ToolStopReason = 'Cancel' | 'Interrupt'

export class ToolStopped extends Data.TaggedError('ToolStopped')<{
  readonly reason: ToolStopReason
}> {}

export type ToolStop = {
  readonly deliverCell?: (delivery: CellDelivery) => void
  readonly requested: Effect.Effect<ToolStopReason>
  readonly commit: <A, E>(
    start: () => Effect.Effect<A, E>,
    discard?: (value: A) => Effect.Effect<void>,
  ) => Effect.Effect<A, E | ToolStopped>
}

type ToolExecution = {
  readonly lockMode: ToolLockMode
  readonly run: (
    context: ToolContext,
    stop?: ToolStop,
  ) => Effect.Effect<ToolOutput, ToolFailure | ToolStopped>
}

type FileOperation = {
  readonly operation: 'Read' | 'Changed'
  readonly path: string
}

export type FileOperations = (call: {
  readonly name: string
  readonly arguments: Schema.Json
  readonly nested: boolean
}) => ReadonlyArray<FileOperation>

export type Tool = {
  readonly definition: ToolDefinition
  readonly readOnly?: boolean
  readonly yieldOnStop?: boolean
  readonly fileOperations: (input: Schema.Json, nested?: boolean) => ReadonlyArray<FileOperation>
  readonly prepare: {
    (input: Schema.Json, nested?: boolean): Effect.Effect<ToolExecution, ToolFailure>
    readonly immediate?: (input: Schema.Json) => Option.Option<ToolExecution>
  }
}

type DefinitionInput<A, O = never> = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.Codec<A, unknown>
  readonly outputSchema?: Schema.Codec<O, O> | undefined
  readonly format?: ToolDefinition['format']
  readonly scriptInputKey?: (keyof A & string) | undefined
}

const jsonSchemaDocument = (codec: Schema.Top) => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(codec)

  return Schema.decodeUnknownSync(Schema.Json)(
    Object.keys(definitions).length ? { ...schema, $defs: definitions } : schema,
  )
}

export const toolDefinition = <A, O>({
  name,
  description,
  inputSchema,
  outputSchema,
  format,
  scriptInputKey,
}: DefinitionInput<A, O>): ToolDefinition => {
  const input = { name, description, inputSchema: jsonSchemaDocument(inputSchema) }

  const definition =
    outputSchema === undefined
      ? input
      : { ...input, outputSchema: jsonSchemaDocument(outputSchema) }

  const formatted = format === undefined ? definition : { ...definition, format }

  return scriptInputKey === undefined ? formatted : { ...formatted, scriptInputKey }
}

type ToolSpec<A, O extends ToolOutput> = DefinitionInput<A, O> & {
  readonly lockMode: ToolLockMode | ((args: A) => ToolLockMode)
  readonly readOnly?: boolean
  readonly yieldOnStop?: boolean
  readonly allowExtraArguments?: boolean
  readonly fileOperations?: (args: A) => ReadonlyArray<FileOperation>
}

type RunTool<A, O extends ToolOutput> = (
  args: A,
  context: ToolContext,
  stop?: ToolStop,
) => Effect.Effect<O, ToolFailure | ToolStopped>

const resolved = <A, E>(effect: Effect.Effect<A, E>): effect is Exit.Exit<A, E> =>
  Exit.isExit(effect)

export const compileTool = <A, O extends ToolOutput = ToolOutput>(spec: ToolSpec<A, O>) => {
  const {
    name,
    inputSchema,
    lockMode,
    readOnly = false,
    yieldOnStop = false,
    scriptInputKey,
    allowExtraArguments,
    fileOperations,
  } = spec

  const definition = toolDefinition(spec)
  const options = { onExcessProperty: allowExtraArguments ? 'ignore' : 'error' } as const
  const decode = Schema.decodeUnknownEffect(inputSchema, options)
  const decodeOption = Schema.decodeUnknownOption(inputSchema, options)

  const scriptInput = (input: Schema.Json, nested?: boolean) =>
    nested && scriptInputKey && typeof input === 'string' ? { [scriptInputKey]: input } : input

  const operations: Tool['fileOperations'] = (input, nested) =>
    fileOperations
      ? Option.match(decodeOption(scriptInput(input, nested)), {
          onNone: () => [],
          onSome: fileOperations,
        })
      : []

  const bind = (run: RunTool<A, O>): Tool => {
    const execution = (args: A): ToolExecution => ({
      lockMode: typeof lockMode === 'function' ? lockMode(args) : lockMode,
      run: (context, stop) => run(args, context, stop),
    })

    const prepare = (input: Schema.Json, nested?: boolean) =>
      decode(scriptInput(input, nested)).pipe(
        Effect.mapError(
          (error) =>
            new ToolFailure({
              message: `Invalid arguments for ${name}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
            }),
        ),
        Effect.map(execution),
      )

    if (lockMode === 'none') {
      const inspect = Option.liftThrowable(decode)

      prepare.immediate = (input: Schema.Json) =>
        Option.flatMap(inspect(input), (result) =>
          resolved(result) && Exit.isSuccess(result)
            ? Option.some(execution(result.value))
            : Option.none(),
        )
    }

    return { definition, readOnly, yieldOnStop, fileOperations: operations, prepare }
  }

  return { definition, bind, fileOperations: operations }
}

export const defineTool = <A, O extends ToolOutput>(
  spec: ToolSpec<A, O> & {
    readonly outputSchema: Schema.Codec<O, O>
    readonly run: RunTool<A, O>
  },
): Tool => compileTool(spec).bind(spec.run)

export const catalogFileOperations = (names: ReadonlySet<string>) => {
  let bound:
    | {
        readonly handlers: ReadonlyMap<string, Tool['fileOperations']>
        readonly resolve: FileOperations
      }
    | undefined

  return (registry: ToolRegistry['Service']) => {
    const handlers = new Map<string, Tool['fileOperations']>()
    let same = true

    for (const name of names) {
      const tool = registry.get(name)

      if (Option.isSome(tool)) {
        handlers.set(name, tool.value.fileOperations)

        same &&= bound?.handlers.get(name) === tool.value.fileOperations
      }
    }

    if (same && bound?.handlers.size === handlers.size) {
      return bound.resolve
    }

    const resolve: FileOperations = ({ name, arguments: input, nested }) =>
      handlers.get(name)?.(input, nested) ?? []

    bound = { handlers, resolve }

    return resolve
  }
}

export const registryFileOperations = (registry: { readonly fileOperations: FileOperations }) =>
  registry.fileOperations

export class ToolRegistry extends Context.Service<
  ToolRegistry,
  {
    readonly definitions: ReadonlyArray<ToolDefinition>
    readonly fileOperations?: FileOperations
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

export const readOnlyDefinitions = (
  registry: Pick<ToolRegistry['Service'], 'definitions' | 'get'>,
) =>
  registry.definitions.filter(({ name }) =>
    Option.exists(registry.get(name), ({ readOnly }) => readOnly === true),
  )
