import { Schema } from 'effect'

export const ProjectFolder = Schema.Struct({
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.String),
  git: Schema.Boolean,
  added: Schema.Boolean,
})

export type ProjectFolder = typeof ProjectFolder.Type

export const ProjectChoice = Schema.Struct({
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
})

export type ProjectChoice = typeof ProjectChoice.Type

export const projectNameLimit = 80

export const ProjectName = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isMaxLength(projectNameLimit),
)

export const ProjectSummary = Schema.Struct({
  ...ProjectChoice.fields,
  shown: Schema.NonEmptyString,
})

export type ProjectSummary = typeof ProjectSummary.Type

export const ProjectDefaults = Schema.Struct({
  host: Schema.NonEmptyString,
  folder: Schema.NonEmptyString,
})

export type ProjectDefaults = typeof ProjectDefaults.Type

export const ProjectNamingSettings = Schema.Struct({
  automaticTitles: Schema.Boolean,
  branchNaming: Schema.Literals(['message', 'semantic']),
  namingModel: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
})

export type ProjectNamingSettings = typeof ProjectNamingSettings.Type

const { automaticTitles, branchNaming, namingModel } = ProjectNamingSettings.fields

export const ProjectNamingChange = Schema.Union([
  Schema.Struct({ field: Schema.Literal('automaticTitles'), value: automaticTitles }),
  Schema.Struct({ field: Schema.Literal('branchNaming'), value: branchNaming }),
  Schema.Struct({ field: Schema.Literal('namingModel'), value: Schema.requiredKey(namingModel) }),
])

export type ProjectNamingChange = typeof ProjectNamingChange.Type

export const ProjectTarget = Schema.Struct({
  shown: Schema.NonEmptyString,
  exists: Schema.Boolean,
})

export type ProjectTarget = typeof ProjectTarget.Type

export const FolderPath = Schema.NonEmptyString.check(Schema.isMaxLength(1024))
