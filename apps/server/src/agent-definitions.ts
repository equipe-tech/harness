import { join } from 'node:path'

import { speeds, thinkingLevels } from '@harness/agent-loop/model-provider'
import {
  AgentDefinitionError,
  AgentDefinitions,
  isDefinitionName,
} from '@harness/agent-loop/worker-role'
import type { AgentDefinition } from '@harness/agent-loop/worker-role'
import { Array as Arr, Effect, FileSystem, Layer, Option, Schema, SchemaIssue } from 'effect'

import { within } from './checkout-access.ts'
import { frontMatterBlock, parseYaml } from './front-matter.ts'
import { openNoFollow, readFilePrefix } from './no-follow-file.ts'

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

    if (!within(root, real)) {
      return yield* invalidDefinition(path)('It links outside its project or home directory.')
    }

    return real
  })

const readContent = (fs: FileSystem.FileSystem, root: string, file: string) =>
  Effect.gen(function* () {
    const invalid = invalidDefinition(file)
    const tooLarge = () => invalid('It is larger than 64 KiB.')
    const path = yield* resolveWithin(fs, root, file)

    const handle = yield* openNoFollow(path)
    const opened = yield* Effect.tryPromise(() => handle.stat({ bigint: true }))

    if (!opened.isFile()) {
      return yield* invalid('It is not a file.')
    }

    if (opened.size > definitionLimit) {
      return yield* tooLarge()
    }

    const entry = yield* fs.stat(path)

    if (
      entry.dev !== opened.dev ||
      !Option.contains(entry.ino, opened.ino) ||
      (yield* fs.realPath(path)) !== path
    ) {
      return yield* invalid('It changed while it was opened.')
    }

    const bytes = yield* readFilePrefix(handle, definitionLimit + 1)

    if (bytes.length > definitionLimit) {
      return yield* tooLarge()
    }

    return new TextDecoder().decode(bytes)
  }).pipe(
    Effect.scoped,
    Effect.mapError((error) =>
      error instanceof AgentDefinitionError
        ? error
        : invalidDefinition(file)('It could not be read.'),
    ),
  )

const readDefinition = (fs: FileSystem.FileSystem, root: string, file: string) =>
  Effect.flatMap(readContent(fs, root, file), (text) => parseDefinition(file, text))

const folderDefinitions = (fs: FileSystem.FileSystem, directory: string) => {
  const folder = join(directory, agentsFolder)

  return Effect.gen(function* () {
    const root = yield* fs.realPath(directory)
    const path = yield* resolveWithin(fs, root, folder)
    const entries = yield* fs.readDirectory(path)

    return entries
      .flatMap((entry) => {
        const name = entry.slice(0, -extension.length)

        return entry.endsWith(extension) && isDefinitionName(name)
          ? [{ name, root, file: join(folder, entry) }]
          : []
      })
      .toSorted((left, right) => left.name.localeCompare(right.name))
  }).pipe(
    Effect.catchTag('PlatformError', ({ reason }) =>
      reason._tag === 'NotFound'
        ? Effect.succeed([])
        : Effect.fail(invalidDefinition(folder)('It could not be listed.')),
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
