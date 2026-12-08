import { join } from 'node:path'

import { SkillName } from '@harness/contracts/mention'
import type { Mention, SkillSource, SubmittedMention } from '@harness/contracts/mention'
import type { SkillSummary } from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, Schema } from 'effect'
import type { FileSystem } from 'effect'

type FoundSkill = SkillSummary & { readonly path: string }

const FrontMatter = Schema.Struct({
  name: SkillName,
  description: Schema.NonEmptyString,
})

const decodeFrontMatter = Schema.decodeUnknownEffect(FrontMatter)

const frontMatter = (content: string) =>
  Effect.try(() =>
    Bun.YAML.parse(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)?.[1] ?? ''),
  )

const readSkill = (fs: FileSystem.FileSystem, root: string, source: SkillSource, entry: string) => {
  const path = join(root, entry, 'SKILL.md')

  return fs.readFileString(path).pipe(
    Effect.flatMap(frontMatter),
    Effect.flatMap(decodeFrontMatter),
    Effect.map(({ name, description }): FoundSkill => ({ name, description, source, path })),
    Effect.option,
  )
}

const sourceSkills = (fs: FileSystem.FileSystem, root: string, source: SkillSource) =>
  fs.readDirectory(root).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
    Effect.flatMap((entries) =>
      Effect.forEach(
        entries.toSorted((left, right) => left.localeCompare(right)),
        (entry) => readSkill(fs, root, source, entry),
        {
          concurrency: 8,
        },
      ),
    ),
    Effect.map((found) =>
      Arr.getSomes(found).filter(
        (skill, index, all) => all.findIndex(({ name }) => name === skill.name) === index,
      ),
    ),
  )

export const listSkills = (fs: FileSystem.FileSystem, directory: string, home: string) =>
  Effect.map(
    Effect.all([
      sourceSkills(fs, join(directory, '.agents', 'skills'), 'Project'),
      sourceSkills(fs, join(home, '.agents', 'skills'), 'Personal'),
    ]),
    (sources) => sources.flat(),
  )

export const resolveSkillMentions = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  mentions: ReadonlyArray<SubmittedMention>,
) =>
  Effect.gen(function* () {
    const skills = mentions.some(({ target }) => target._tag === 'Skill')
      ? yield* listSkills(fs, directory, home)
      : []

    return yield* Effect.forEach(mentions, ({ target, ...range }) => {
      if (target._tag !== 'Skill') {
        return Effect.succeed<Mention>({ ...range, target })
      }

      const found = skills.find(
        ({ name, source }) => name === target.name && source === target.source,
      )

      return found === undefined
        ? Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
        : Effect.succeed<Mention>({ ...range, target: { ...target, path: found.path } })
    })
  })
