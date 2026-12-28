import { join } from 'node:path'

import { SkillName } from '@harness/contracts/mention'
import type { Mention, SkillSource, SubmittedMention } from '@harness/contracts/mention'
import type { SkillSummary } from '@harness/contracts/mention-sources'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, FileSystem, Option, Schema, Stream } from 'effect'

import { frontMatterBlock, parseYaml } from './front-matter.ts'
import { git, gitOutput, readCheckout } from './git-checkout.ts'
import { committedBase } from './remote-base.ts'

type FoundSkill = SkillSummary & { readonly entry: string; readonly modelInvocation: boolean }

const skillsFolder = join('.agents', 'skills')

const current: Checkout = { _tag: 'Current' }

const FrontMatter = Schema.Struct({
  name: SkillName,
  description: Schema.NonEmptyString,
  'disable-model-invocation': Schema.optionalKey(Schema.Unknown),
})

const decodeFrontMatter = Schema.decodeUnknownEffect(FrontMatter)

const headerLimit = 16 * 1024

const closedHeader = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u

const headerText = <E>(bytes: Stream.Stream<Uint8Array, E>) =>
  bytes.pipe(
    Stream.decodeText(),
    Stream.scan(
      () => '',
      (text, chunk) => text + chunk,
    ),
    Stream.takeUntil((text) => text.length > headerLimit || closedHeader.test(text)),
    Stream.runLast,
    Effect.map(Option.getOrElse(() => '')),
  )

const fileHeader = (fs: FileSystem.FileSystem, path: string) =>
  fs
    .stat(path)
    .pipe(
      Effect.flatMap(({ type }) =>
        type === 'File' ? headerText(fs.stream(path, { chunkSize: 4096 })) : Effect.succeed(''),
      ),
    )

const frontMatter = (text: string) =>
  parseYaml(
    Option.match(
      Option.filter(frontMatterBlock(text), ({ length }) => length <= headerLimit),
      { onNone: () => '', onSome: ({ yaml }) => yaml },
    ),
  )

const foundSkill = <E>(content: Effect.Effect<string, E>, source: SkillSource, entry: string) =>
  content.pipe(
    Effect.flatMap(frontMatter),
    Effect.flatMap(decodeFrontMatter),
    Effect.map((header): FoundSkill => ({
      name: header.name,
      description: header.description,
      source,
      entry,
      modelInvocation:
        header['disable-model-invocation'] === undefined ||
        header['disable-model-invocation'] === false,
    })),
    Effect.option,
  )

const firstByName = (
  entries: ReadonlyArray<string>,
  read: (entry: string) => Effect.Effect<Option.Option<FoundSkill>>,
) =>
  Effect.forEach(
    entries.toSorted((left, right) => left.localeCompare(right)),
    read,
    { concurrency: 8 },
  ).pipe(
    Effect.map((found) =>
      Arr.getSomes(found).filter(
        (skill, index, all) => all.findIndex(({ name }) => name === skill.name) === index,
      ),
    ),
  )

const directorySkills = (fs: FileSystem.FileSystem, directory: string, source: SkillSource) => {
  const root = join(directory, skillsFolder)

  return fs.readDirectory(root).pipe(
    Effect.catchTag('PlatformError', ({ reason }) =>
      reason._tag === 'NotFound'
        ? Effect.succeed<ReadonlyArray<string>>([])
        : Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    ),
    Effect.flatMap((entries) =>
      firstByName(entries, (entry) =>
        foundSkill(fileHeader(fs, join(root, entry, 'SKILL.md')), source, entry),
      ),
    ),
  )
}

const refSkills = (project: string, ref: string) => {
  const tree = `${ref}:.agents/skills`

  return git(project, ['ls-tree', '-z', '--name-only', tree]).pipe(
    Effect.map((output) => output.split('\0').filter(Boolean)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
    Effect.flatMap((entries) =>
      firstByName(entries, (entry) =>
        foundSkill(
          headerText(gitOutput(project, ['show', `${tree}/${entry}/SKILL.md`])),
          'Project',
          entry,
        ),
      ),
    ),
  )
}

const committedRef = (fs: FileSystem.FileSystem, project: string, checkout: Checkout) =>
  Effect.gen(function* () {
    if (checkout._tag === 'NewWorktree') {
      const { namespace, branch } = yield* committedBase(project, checkout)

      return Option.some(`${namespace}/${branch}`)
    }

    if (checkout._tag !== 'Branch') {
      return Option.none<string>()
    }

    const { branch } = yield* readCheckout(project)

    return branch === checkout.branch
      ? Option.none<string>()
      : Option.some(`refs/heads/${checkout.branch}`)
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs))

export const personalSkills = (fs: FileSystem.FileSystem, home: string) =>
  directorySkills(fs, home, 'Personal')

export const skillsFrom = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  ref: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const project = Option.isSome(ref)
      ? yield* refSkills(directory, ref.value)
      : yield* directorySkills(fs, directory, 'Project')

    return [...project, ...(yield* personalSkills(fs, home))]
  })

export const listSkills = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  checkout: Checkout = current,
) =>
  Effect.flatMap(committedRef(fs, directory, checkout), (ref) =>
    skillsFrom(fs, directory, home, ref),
  )

export type SkillListing = ReturnType<typeof listSkills>

export const skillPath = (
  { source, entry }: Pick<FoundSkill, 'source' | 'entry'>,
  directory: string,
  home: string,
) => join(source === 'Project' ? directory : home, skillsFolder, entry, 'SKILL.md')

const writtenSkill = /(?<![^\s([{"'`])\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-]|\.\w)/gu

export const invokedSkills = (
  available: SkillListing,
  { text, mentions }: { readonly text: string; readonly mentions: ReadonlyArray<Mention> },
  limit: number,
) => {
  const selected = mentions.flatMap(({ end, target }) =>
    target._tag === 'Skill' && end <= limit ? [target] : [],
  )

  const written = new Set(
    Array.from(text.matchAll(writtenSkill)).flatMap(({ 0: label, 1: name, index: start }) => {
      const end = start + label.length

      return end > limit || mentions.some((mention) => mention.start < end && start < mention.end)
        ? []
        : [name]
    }),
  )

  if (selected.length === 0 && written.size === 0) {
    return Effect.succeed([])
  }

  return available.pipe(
    Effect.map((skills) =>
      skills.filter(
        ({ name, source, modelInvocation }, index) =>
          selected.some((target) => target.name === name && target.source === source) ||
          (written.has(name) &&
            modelInvocation &&
            skills.findIndex((skill) => skill.name === name) === index),
      ),
    ),
    Effect.orElseSucceed(() => []),
  )
}

const isSkill = ({ target }: SubmittedMention) => target._tag === 'Skill'

const skillLocator = (
  available: SkillListing,
  home: string,
  mentions: ReadonlyArray<SubmittedMention>,
) =>
  Effect.gen(function* () {
    const skills = mentions.some(isSkill) ? yield* available : []

    const located = yield* Effect.forEach(mentions, ({ target, ...range }) => {
      if (target._tag !== 'Skill') {
        return Effect.succeed((): Mention => ({ ...range, target }))
      }

      const found = skills.find(
        ({ name, source }) => name === target.name && source === target.source,
      )

      return found === undefined
        ? Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
        : Effect.succeed((checkoutDirectory: string): Mention => ({
            ...range,
            target: { ...target, path: skillPath(found, checkoutDirectory, home) },
          }))
    })

    return (checkoutDirectory: string) => located.map((locate) => locate(checkoutDirectory))
  })

export const resolveSkillMentions = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  mentions: ReadonlyArray<SubmittedMention>,
) =>
  Effect.map(skillLocator(listSkills(fs, directory, home), home, mentions), (locate) =>
    locate(directory),
  )

export const skillMentionsBeforeCheckout = (
  fs: FileSystem.FileSystem,
  project: string,
  checkout: Checkout,
  home: string,
  mentions: ReadonlyArray<SubmittedMention>,
  baseCommit = Option.none<string>(),
) =>
  Effect.gen(function* () {
    const ref = mentions.some(isSkill)
      ? Option.isSome(baseCommit)
        ? baseCommit
        : yield* committedRef(fs, project, checkout)
      : Option.none<string>()

    const committed = Option.isSome(ref)
      ? yield* skillLocator(skillsFrom(fs, project, home, ref), home, mentions)
      : undefined

    return (directory: string) =>
      Effect.gen(function* () {
        const available = yield* Effect.cached(listSkills(fs, directory, home))
        const locate = committed ?? (yield* skillLocator(available, home, mentions))

        return { mentions: locate(directory), available }
      })
  })
