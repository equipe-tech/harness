import { Array as Arr } from 'effect'
import type { Schema } from 'effect'

import type { ToolDefinition } from './tool-registry.ts'

const array = (value: Schema.Json | undefined): value is Schema.JsonArray => Array.isArray(value)

const object = (value: Schema.Json | undefined): Schema.JsonObject | undefined =>
  typeof value === 'object' && value !== null && !array(value) ? value : undefined

const describe = (
  value: Schema.Json,
  definitions?: Readonly<Record<string, Schema.Json>>,
  depth = 0,
): string => {
  const schema = object(value)

  if (!schema) {
    return 'unknown'
  }

  const { type, properties, required, items, anyOf, enum: values, const: literal, $ref } = schema

  if (typeof $ref === 'string') {
    return describe(
      depth < 8 ? (definitions?.[$ref.slice(8)] ?? null) : null,
      definitions,
      depth + 1,
    )
  }

  if (literal !== undefined) {
    return JSON.stringify(literal)
  }

  if (array(values)) {
    return values.map((entry) => JSON.stringify(entry)).join(' | ')
  }

  if (array(anyOf)) {
    return anyOf.map((entry) => describe(entry, definitions, depth + 1)).join(' | ')
  }

  return describeType(
    type,
    properties,
    required,
    (entry) => (depth < 8 ? describe(entry, definitions, depth + 1) : 'unknown'),
    items,
  )
}

const isIdentifier = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name)

const describeType = (
  type: Schema.Json | undefined,
  properties: Schema.Json | undefined,
  required: Schema.Json | undefined,
  describe: (entry: Schema.Json) => string,
  items: Schema.Json | undefined,
) => {
  switch (type) {
    case 'array':
      return `Array<${describe(items ?? null)}>`
    case 'object': {
      const fields = Object.entries(object(properties) ?? {})

      if (fields.length === 0) {
        return 'Record<string, unknown>'
      }

      const keys = new Set(array(required) ? required : [])

      return `{ ${fields.map(([key, field]) => `${isIdentifier(key) ? key : JSON.stringify(key)}${keys.has(key) ? '' : '?'}: ${describe(field)}`).join('; ')} }`
    }
    case 'integer':
      return 'number'
    default:
      return typeof type === 'string' && ['number', 'string', 'boolean', 'null'].includes(type)
        ? type
        : 'unknown'
  }
}

const signature = (schema: Schema.Json) => describe(schema, object(object(schema)?.$defs))

const declaration = (
  { name, description, inputSchema, scriptInputKey }: ToolDefinition,
  result: string,
) => {
  const accessor = isIdentifier(name) ? `.${name}` : `[${JSON.stringify(name)}]`
  const args = (scriptInputKey ? 'string | ' : '') + signature(inputSchema)

  return `tools${accessor}(args: ${args}): Promise<${result}>\n${description}`
}

export const execDescription = (tools: ReadonlyArray<ToolDefinition>): string => {
  const entries = tools.map((tool) => ({
    tool,
    result: tool.outputSchema === undefined ? 'unknown' : signature(tool.outputSchema),
  }))

  const aliases = new Map<string, string>()

  for (const [shape, uses] of Object.entries(Arr.groupBy(entries, ({ result }) => result))) {
    const name = `Result${aliases.size + 1}`
    const savings = (shape.length - name.length) * uses.length

    if (savings > `type ${name} = ${shape}\n`.length) {
      aliases.set(shape, name)
    }
  }

  return [
    'Fresh isolated JavaScript. Send raw source or JSON code, no fences. No imports or timers.',
    'Await tools.name(args); failures reject. Use Promise.all for independent calls. Only text(value) and the last expression produce output.',
    'After 10000 ms use wait with the returned cell ID, not a new exec. Optional first line: // @exec: {"yield_time_ms":1000,"max_output_tokens":2000}',
    ...Array.from(aliases, ([shape, name]) => `type ${name} = ${shape}`),
    ...entries.map(({ tool, result }) => declaration(tool, aliases.get(result) ?? result)),
  ].join('\n')
}
