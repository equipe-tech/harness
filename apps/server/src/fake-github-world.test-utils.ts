import { Record as Dictionary, String as Text, Unknown } from 'effect/Schema'

const PullFields = Dictionary(Text, Unknown)

export type Pull = typeof PullFields.Type

export type Repository = {
  readonly defaultBranch: string
  readonly parent: string | null
  readonly permission: string
  readonly preferred: string
  readonly pulls: ReadonlyArray<Pull>
  readonly stacks: ReadonlyArray<{
    readonly number: number
    readonly base: string
    readonly pulls: ReadonlyArray<number>
  }>
}

type Reply = {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly merges?: number
}

export type World = {
  readonly repositories: Readonly<Record<string, Repository>>
  readonly script: Readonly<Record<string, ReadonlyArray<Reply | null>>>
  readonly stackless: boolean
  readonly drift?: { readonly from: number; readonly pull: number; readonly fields: Pull }
}

export type Call = {
  readonly kind: string
  readonly path: string
  readonly input: string
  readonly token: string | undefined
}
