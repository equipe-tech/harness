import { join } from 'node:path'

import { SkillName } from '@harness/contracts/mention'
import type { Mention, SkillSource, SubmittedMention } from '@harness/contracts/mention'
import type { SkillSummary } from '@harness/contracts/mention-sources'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, FileSystem, Option, Schema, Stream } from 'effect'

import { frontMatterBlock, parseYaml } from './front-matter.ts'
import { git, gitOutput, readCheckout } from './git-checkout.ts'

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

const branchSkills = (project: string, branch: string) => {
  const tree = `refs/heads/${branch}:.agents/skills`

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

const committedBranch = (fs: FileSystem.FileSystem, project: string, checkout: Checkout) =>
  Effect.gen(function* () {
    if (checkout._tag === 'NewWorktree') {
      return Option.some(checkout.base)
    }

    if (checkout._tag !== 'Branch') {
      return Option.none<string>()
    }

    const { branch } = yield* readCheckout(project)

    return branch === checkout.branch ? Option.none<string>() : Option.some(checkout.branch)
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs))

const skillsFrom = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  branch: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const project = Option.isSome(branch)
      ? yield* branchSkills(directory, branch.value)
      : yield* directorySkills(fs, directory, 'Project')

    return [...project, ...(yield* directorySkills(fs, home, 'Personal'))]
  })

export const listSkills = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  checkout: Checkout = current,
) =>
  Effect.flatMap(committedBranch(fs, directory, checkout), (branch) =>
    skillsFrom(fs, directory, home, branch),
  )

export type SkillListing = ReturnType<typeof listSkills>

export const skillPath = (
  { source, entry }: Pick<FoundSkill, 'source' | 'entry'>,
  directory: string,
  home: string,
) => join(source === 'Project' ? directory : home, skillsFolder, entry, 'SKILL.md')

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
) =>
  Effect.gen(function* () {
    const branch = mentions.some(isSkill)
      ? yield* committedBranch(fs, project, checkout)
      : Option.none<string>()

    const committed = Option.isSome(branch)
      ? yield* skillLocator(skillsFrom(fs, project, home, branch), home, mentions)
      : undefined

    return (directory: string) =>
      Effect.gen(function* () {
        const available = yield* Effect.cached(listSkills(fs, directory, home))
        const locate = committed ?? (yield* skillLocator(available, home, mentions))

        return { mentions: locate(directory), available }
      })
  })
