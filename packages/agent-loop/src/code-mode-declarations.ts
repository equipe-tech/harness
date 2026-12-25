import { Array as Arr } from 'effect'
import type { Schema } from 'effect'

import type { ToolDefinition } from './tool-registry.ts'

const array = (value: Schema.Json | undefined): value is Schema.JsonArray => Array.isArray(value)

const object = (value: Schema.Json | undefined): Schema.JsonObject | undefined =>
  typeof value === 'object' && value !== null && !array(value) ? value : undefined

const referenced = (ref: string, definitions?: Schema.JsonObject) =>
  ref.startsWith('#/$defs/') ? (definitions?.[ref.slice(8)] ?? null) : null

const describe = (value: Schema.Json, definitions?: Schema.JsonObject, depth = 0): string => {
  const schema = object(value)

  if (!schema) {
    return 'unknown'
  }

  const { type, properties, required, items, anyOf, enum: values, const: literal, $ref } = schema

  if (typeof $ref === 'string') {
    return describe(depth < 8 ? referenced($ref, definitions) : null, definitions, depth + 1)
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

export const accessor = (name: string) =>
  isIdentifier(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`

const declaration = (name: string, args: string, result: string) =>
  `${accessor(name)}(args: ${args}): Promise<${result}>`

const fieldNotes = (schema: Schema.Json) => {
  const definitions = object(object(schema)?.$defs)
  const notes = new Set<string>()

  const visit = (value: Schema.Json, path: string, depth: number): void => {
    const node = object(value)

    if (!node || depth > 8) {
      return
    }

    if (path && typeof node.description === 'string') {
      notes.add(`${path}: ${node.description}`)
    }

    const descend = (entry: Schema.Json) => visit(entry, path, depth + 1)

    if (typeof node.$ref === 'string') {
      descend(referenced(node.$ref, definitions))
    }

    if (array(node.anyOf)) {
      node.anyOf.forEach(descend)
    }

    if (node.items) {
      visit(node.items, path + '[]', depth + 1)
    }

    Object.entries(object(node.properties) ?? {}).forEach(([name, field]) => {
      visit(field, path ? path + '.' + name : name, depth + 1)
    })
  }

  visit(schema, '', 0)

  return notes
}

const descriptionBudget = 2500

const header = (count: number) =>
  [
    'Fresh isolated JS: raw or JSON code. No fences, imports or timers. No Bun, process, Buffer, TextEncoder or console.',
    'Output: last expression, text(x), image(base64 or Uint8Array). Max 4 PNG/JPEG/GIF/WebP, 2 MiB total.',
    'yield_control() requests a yield only while observed. Text, image or call to rearm. Yields a cell ID only past yield_time_ms; read it before calling wait. Optional first line: // @exec: {"yield_time_ms":1000,"max_output_tokens":2000}',
    ...(count > 0
      ? [
          'Await tools.name(args); errors reject. Parallel: Promise.all.',
          'api(): names; api("name"): help; api({query,namespace?,limit?}): ranked signatures.',
          '// @exec: {"durable":true} allows sequential read/files/search and text only. await suspend() once; resume offline.',
        ]
      : ['No work tools installed.']),
    'store(key, json) commits on success; undefined deletes (256 KiB/value, 1 MiB/thread). load(key): copy or undefined. Nonempty string keys.',
  ].join('\n')

export const cellCatalog = (tools: ReadonlyArray<ToolDefinition>) => {
  const entries = tools.map((tool) => ({
    tool,
    args: (tool.scriptInputKey ? 'string | ' : '') + signature(tool.inputSchema),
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

  let description = header(tools.length)

  const include = (line: string) => {
    if (Buffer.byteLength(description) + 1 + Buffer.byteLength(line) > descriptionBudget) {
      return false
    }

    description += '\n' + line

    return true
  }

  const included = new Set<string>()

  for (const { tool, args, result } of entries) {
    const alias = aliases.get(result)
    const line = declaration(tool.name, args, alias ?? result)
    const definition = alias && !included.has(alias) ? `type ${alias} = ${result}\n` : ''

    if (line.length > 256 || !include(definition + line)) {
      include(`${accessor(tool.name)}(...) - see api(${JSON.stringify(tool.name)})`)
    } else if (alias) {
      included.add(alias)
    }
  }

  const catalog = entries.map(({ tool, args, result }) => ({
    name: tool.name,
    help: [
      declaration(tool.name, args, result),
      tool.description,
      ...fieldNotes(tool.inputSchema),
    ].join('\n'),
  }))

  return { description, catalog }
}
