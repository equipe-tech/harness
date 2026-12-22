import {
  Array as List,
  Boolean as Flag,
  Int,
  NullOr,
  optionalKey,
  Record,
  String as Text,
  Struct,
  Unknown,
} from 'effect/Schema'

export const Pull = Record(Text, Unknown)

export type Pull = typeof Pull.Type

const Repository = Struct({
  defaultBranch: Text,
  parent: NullOr(Text),
  permission: Text,
  preferred: Text,
  pulls: List(Pull),
  stacks: List(Struct({ number: Int, base: Text, pulls: List(Int) })),
})

export type Repository = typeof Repository.Type

const Reply = Struct({
  code: Int,
  stdout: Text,
  stderr: Text,
  merges: optionalKey(Int),
})

export const World = Struct({
  repositories: Record(Text, Repository),
  script: Record(Text, List(NullOr(Reply))),
  stackless: Flag,
  drift: optionalKey(Struct({ from: Int, pull: Int, fields: Pull })),
})

export type World = typeof World.Type

export const Call = Struct({ kind: Text, path: Text, input: Text })
