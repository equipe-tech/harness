import { join } from 'node:path'

import { speeds, thinkingLevels } from '@harness/agent-loop/model-provider'
import {
  AgentDefinitionError,
  AgentDefinitions,
  isDefinitionName,
} from '@harness/agent-loop/worker-role'
import type { AgentDefinition } from '@harness/agent-loop/worker-role'
import {
  Array as Arr,
  ByteSize,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  SchemaIssue,
} from 'effect'

import { within } from './checkout-access.ts'
import { frontMatterBlock, parseYaml } from './front-matter.ts'

const definitionLimit = 64 * 1024

const listingLimit = 100

const agentsFolder = join('.agents', 'agents')

const extension = '.md'

const Fields = Schema.Record(Schema.String, Schema.Unknown)

const repeatedReadOnly = /^['"]?readonly['"]?[ \t]*:/gmu

const toolListFields = new Set(['tools', 'allowedtools', 'disallowedtools'])

const permissionFault = (field: string) => {
  const plain = field.toLowerCase().replaceAll(/[-_ ]/gu, '')

  if (toolListFields.has(plain)) {
    return `Tool lists are not supported. Remove ${field}, and set readonly: true to restrict the worker.`
  }

  return plain === 'readonly' && field !== 'readonly' ? `Write ${field} as readonly.` : undefined
}

const Header = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  readonly: Schema.optionalKey(Schema.Boolean),
  model: Schema.optionalKey(Schema.NonEmptyString),
  thinking: Schema.optionalKey(Schema.Literals(thinkingLevels)),
  speed: Schema.optionalKey(Schema.Literals(speeds)),
})

const decodeFields = Schema.decodeUnknownEffect(Fields)

const decodeHeader = Schema.decodeUnknownEffect(Header)

const invalidDefinition = (file: string) => (reason: string) =>
  new AgentDefinitionError({ file, reason })

const readHeader = (file: string, yaml: string) =>
  Effect.gen(function* () {
    const invalid = invalidDefinition(file)

    if ((yaml.match(repeatedReadOnly)?.length ?? 0) > 1) {
      return yield* invalid('It sets readonly more than once.')
    }

    const parsed = yield* parseYaml(yaml).pipe(
      Effect.mapError(() => invalid('Its front matter is not valid YAML.')),
    )

    const fields = yield* decodeFields(parsed ?? {}).pipe(
      Effect.mapError(() => invalid('Its front matter must hold key: value fields.')),
    )

    const fault = Object.keys(fields)
      .map(permissionFault)
      .find((reason) => reason !== undefined)

    if (fault !== undefined) {
      return yield* invalid(fault)
    }

    return yield* decodeHeader(fields).pipe(
      Effect.mapError(({ issue }) => invalid(SchemaIssue.makeFormatterDefault()(issue))),
    )
  })

const definitionFrom = (
  { description, readonly = false, model, thinking, speed }: typeof Header.Type,
  instructions: string,
): AgentDefinition => ({
  description,
  instructions,
  readOnly: readonly,
  model: model === 'inherit' ? undefined : model,
  thinking,
  speed,
})

const parseDefinition = (file: string, text: string) =>
  Effect.gen(function* () {
    const source = text.trimStart()
    const block = frontMatterBlock(source)

    const invalid = invalidDefinition(file)

    if (Option.isNone(block) && source.startsWith('---')) {
      return yield* invalid('Its front matter needs an opening and a closing line with only ---.')
    }

    const header = Option.isSome(block) ? yield* readHeader(file, block.value.yaml) : {}
    const instructions = (Option.isSome(block) ? block.value.body : source).trim()

    if (instructions === '') {
      return yield* invalid('It has no instructions.')
    }

    return definitionFrom(header, instructions)
  })

const resolveWithin = (fs: FileSystem.FileSystem, root: string, path: string) =>
  Effect.gen(function* () {
    const real = yield* fs.realPath(path)

    if (!within(yield* fs.realPath(root), real)) {
      return yield* invalidDefinition(path)('It links outside its project or home directory.')
    }

    return real
  })

const readBounded = (handle: FileSystem.File) =>
  Effect.gen(function* () {
    const bytes = new Uint8Array(definitionLimit + 1)
    let length = 0
    let count = -1

    while (count !== 0 && length < bytes.length) {
      count = yield* handle.read(bytes.subarray(length))

      length += count
    }

    return bytes.subarray(0, length)
  })

const sameFile = (left: FileSystem.File.Info, right: FileSystem.File.Info) =>
  left.dev === right.dev && Option.getOrUndefined(left.ino) === Option.getOrUndefined(right.ino)

const readContent = (fs: FileSystem.FileSystem, root: string, file: string) =>
  Effect.gen(function* () {
    const invalid = invalidDefinition(file)
    const tooLarge = () => invalid('It is larger than 64 KiB.')
    const path = yield* resolveWithin(fs, root, file)

    if ((yield* fs.stat(path)).type !== 'File') {
      return yield* invalid('It is not a file.')
    }

    const handle = yield* fs.open(path)
    const opened = yield* handle.stat
    const entry = yield* fs.stat(path)

    if ((yield* fs.realPath(path)) !== path || !sameFile(entry, opened)) {
      return yield* invalid('It changed while it was opened.')
    }

    if (opened.type !== 'File') {
      return yield* invalid('It is not a file.')
    }

    if (ByteSize.isGreaterThan(opened.size, ByteSize.bytes(definitionLimit))) {
      return yield* tooLarge()
    }

    const bytes = yield* readBounded(handle)

    if (bytes.length > definitionLimit) {
      return yield* tooLarge()
    }

    return new TextDecoder().decode(bytes)
  }).pipe(
    Effect.scoped,
    Effect.catchTag('PlatformError', () =>
      Effect.fail(invalidDefinition(file)('It could not be read.')),
    ),
  )

const readDefinition = (fs: FileSystem.FileSystem, root: string, file: string) =>
  Effect.flatMap(readContent(fs, root, file), (text) => parseDefinition(file, text))

const folderDefinitions = (fs: FileSystem.FileSystem, root: string) => {
  const folder = join(root, agentsFolder)

  return resolveWithin(fs, root, folder).pipe(
    Effect.flatMap((path) => fs.readDirectory(path)),
    Effect.catchTag('PlatformError', ({ reason }) =>
      reason._tag === 'NotFound'
        ? Effect.succeed<ReadonlyArray<string>>([])
        : Effect.fail(invalidDefinition(folder)('It could not be listed.')),
    ),
    Effect.map((entries) =>
      entries
        .flatMap((entry) => {
          const name = entry.slice(0, -extension.length)

          return entry.endsWith(extension) && isDefinitionName(name)
            ? [{ name, root, file: join(folder, entry) }]
            : []
        })
        .toSorted((left, right) => left.name.localeCompare(right.name)),
    ),
  )
}

const findDefinition = (fs: FileSystem.FileSystem, directory: string, home: string, name: string) =>
  Effect.gen(function* () {
    for (const root of [directory, home]) {
      const found = (yield* folderDefinitions(fs, root)).find((entry) => entry.name === name)

      if (found !== undefined) {
        return Option.some(yield* readDefinition(fs, found.root, found.file))
      }
    }

    return Option.none<AgentDefinition>()
  })

export const listAgentDefinitions = (fs: FileSystem.FileSystem, directory: string, home: string) =>
  Effect.gen(function* () {
    const project = yield* folderDefinitions(fs, directory)
    const personal = yield* folderDefinitions(fs, home)

    const files = Arr.dedupeWith(
      [...project, ...personal],
      (left, right) => left.name === right.name,
    )

    const loaded = yield* Effect.forEach(
      files.slice(0, listingLimit),
      ({ name, root, file }) =>
        readDefinition(fs, root, file).pipe(
          Effect.map((definition) => ({ name, definition })),
          Effect.option,
        ),
      { concurrency: 8 },
    )

    return { agents: Arr.getSomes(loaded), unread: files.length - loaded.length }
  })

export const agentDefinitionsLayer = (home: string) =>
  Layer.effect(
    AgentDefinitions,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      find: (directory: string, name: string) => findDefinition(fs, directory, home, name),
      list: (directory: string) =>
        Effect.map(listAgentDefinitions(fs, directory, home), ({ agents }) => agents),
    })),
  )
